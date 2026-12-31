import { getLlmErrorDetails } from "./llm-error";

export const MAX_LLM_RETRIES = 5;
export const LLM_STREAM_IDLE_TIMEOUT_MS = 60_000;
export const LLM_FIRST_CHUNK_TIMEOUT_MS = 600_000;

const BASE_RETRY_DELAY_MS = 800;
const RETRYABLE_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export class LlmStreamIdleTimeoutError extends Error {
  constructor() {
    super(`Model stream was idle for ${LLM_STREAM_IDLE_TIMEOUT_MS / 1000} seconds.`);
    this.name = "LlmStreamIdleTimeoutError";
  }
}

export class LlmFirstChunkTimeoutError extends Error {
  constructor() {
    super(`Timed out waiting for the first model chunk after ${LLM_FIRST_CHUNK_TIMEOUT_MS / 1000} seconds.`);
    this.name = "LlmFirstChunkTimeoutError";
  }
}

export class LlmStreamDisconnectedError extends Error {
  constructor() {
    super("Model stream disconnected before completion.");
    this.name = "LlmStreamDisconnectedError";
  }
}

export function getLlmRetryDelayMs(attempt: number, random: () => number = Math.random): number {
  const exponentialDelay = BASE_RETRY_DELAY_MS * 2 ** Math.max(0, attempt - 1);
  const jitter = 0.9 + Math.min(1, Math.max(0, random())) * 0.2;
  return Math.round(exponentialDelay * jitter);
}

export function getLlmRetryAfterMs(error: unknown, now: number = Date.now()): number | undefined {
  const headers = getErrorHeaders(error);
  const retryAfterMs = parseDelay(getHeader(headers, "retry-after-ms"));
  if (retryAfterMs !== undefined) {
    return retryAfterMs;
  }

  const retryAfter = getHeader(headers, "retry-after");
  if (!retryAfter) {
    return undefined;
  }
  const seconds = Number.parseFloat(retryAfter);
  if (Number.isFinite(seconds)) {
    return Math.max(0, Math.round(seconds * 1000));
  }
  const date = Date.parse(retryAfter);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

export function isRetryableLlmError(error: unknown): boolean {
  if (
    error instanceof LlmStreamIdleTimeoutError ||
    error instanceof LlmFirstChunkTimeoutError ||
    error instanceof LlmStreamDisconnectedError
  ) {
    return true;
  }

  const details = getLlmErrorDetails(error);
  const pending = [details];
  let retryableTransportError = false;
  while (pending.length > 0) {
    const detail = pending.shift()!;
    // An HTTP error response classifies the request more reliably than text.
    // Providers may echo tool names such as "socket" in invalid-request errors,
    // and a wrapper may say "connection error" while carrying that response.
    // Defer transport heuristics until we've inspected the whole cause chain.
    if (detail.status !== undefined && detail.status >= 400 && detail.status <= 599) {
      return detail.status === 408 || detail.status === 409 || detail.status === 429 || detail.status >= 500;
    }
    if (detail.code && RETRYABLE_NETWORK_CODES.has(detail.code.toUpperCase())) {
      retryableTransportError = true;
    }
    if (
      /(?:connection (?:error|reset|refused|closed)|fetch failed|network error|socket|timed? ?out|premature close|websocket.*closed)/i.test(
        `${detail.name} ${detail.message}`
      )
    ) {
      retryableTransportError = true;
    }
    pending.push(...(detail.causes ?? []));
  }
  return retryableTransportError;
}

export function waitForLlmRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(abortError(signal));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(finish, delayMs);
    signal?.addEventListener("abort", cancel, { once: true });

    function finish(): void {
      signal?.removeEventListener("abort", cancel);
      resolve();
    }

    function cancel(): void {
      clearTimeout(timer);
      reject(abortError(signal));
    }
  });
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error("Request was aborted.");
  error.name = "AbortError";
  return error;
}

function getErrorHeaders(error: unknown): unknown {
  const seen = new Set<object>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const record = current as Record<string, unknown>;
    if (record.headers) {
      return record.headers;
    }
    current = record.cause;
  }
  return undefined;
}

function getHeader(headers: unknown, name: string): string | undefined {
  if (headers && typeof (headers as { get?: unknown }).get === "function") {
    const value = (headers as { get(name: string): unknown }).get(name);
    return typeof value === "string" ? value.trim() : undefined;
  }
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    return undefined;
  }
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  return typeof entry?.[1] === "string" ? entry[1].trim() : undefined;
}

function parseDelay(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const delay = Number.parseFloat(value);
  return Number.isFinite(delay) ? Math.max(0, Math.round(delay)) : undefined;
}
