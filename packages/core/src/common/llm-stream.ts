import type OpenAI from "openai";
import { Stream } from "openai/core/streaming";
import {
  LLM_FIRST_CHUNK_TIMEOUT_MS,
  LLM_STREAM_IDLE_TIMEOUT_MS,
  LlmFirstChunkTimeoutError,
  LlmStreamIdleTimeoutError,
} from "./llm-retry";

/** Owns the timers and cancellation for one request, including the wait for headers. */
export class LlmStreamAttempt {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private firstChunkTimer?: ReturnType<typeof setTimeout>;
  private rejectPending?: (error: unknown) => void;

  constructor(private readonly outerSignal?: AbortSignal) {
    outerSignal?.addEventListener("abort", this.forwardAbort, { once: true });
    this.firstChunkTimer = setTimeout(
      () => this.interrupt(new LlmFirstChunkTimeoutError()),
      LLM_FIRST_CHUNK_TIMEOUT_MS
    );
    this.resetIdleTimer();
  }

  private readonly forwardAbort = () => this.interrupt(this.outerSignal?.reason);

  private interrupt(error: unknown): void {
    // Reject before aborting fetch: the SDK can turn cancellation into a clean EOF.
    this.rejectPending?.(error);
    this.controller.abort(error);
  }

  private resetIdleTimer(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.interrupt(new LlmStreamIdleTimeoutError()), LLM_STREAM_IDLE_TIMEOUT_MS);
  }

  // Reads are sequential. A heartbeat only moves the timer, leaving the pending
  // read interruptible without retaining a Promise.race handler for every chunk.
  waitFor<T>(read: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.rejectPending = reject;
      if (this.signal.aborted) reject(this.signal.reason);
      Promise.resolve(read).then(resolve, reject);
    });
  }

  receivedChunk(): void {
    clearTimeout(this.firstChunkTimer);
    this.firstChunkTimer = undefined;
    this.resetIdleTimer();
  }

  parseResponse(response: Response, client: OpenAI): Stream<unknown> {
    // SSE comments are discarded by the SDK. Track only line boundaries so
    // split comments and CRLF work without buffering or decoding model text.
    let lineStart = true;
    let comment = false;
    const monitor = new TransformStream<Uint8Array, Uint8Array>({
      transform: (bytes, output) => {
        if (this.firstChunkTimer !== undefined) {
          let heartbeat = false;
          for (const byte of bytes) {
            if (byte === 10 || byte === 13) {
              heartbeat ||= comment;
              lineStart = true;
              comment = false;
            } else if (lineStart) {
              comment = byte === 58; // ':'
              lineStart = false;
            }
          }
          if (heartbeat) this.resetIdleTimer();
        }
        output.enqueue(bytes);
      },
    });
    const body = response.body?.pipeThrough(monitor, { signal: this.signal });
    return Stream.fromSSEResponse(new Response(body, { headers: response.headers }), this.controller, client);
  }

  dispose(failed = false): void {
    clearTimeout(this.idleTimer);
    clearTimeout(this.firstChunkTimer);
    this.firstChunkTimer = undefined;
    this.rejectPending = undefined;
    this.outerSignal?.removeEventListener("abort", this.forwardAbort);
    if (failed) this.controller.abort();
  }
}
