import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import OpenAI from "openai";
import { SessionManager } from "../session";

const idleError = "Model stream was idle for 60 seconds.";
const heartbeat = ": keep-alive\n\n";

async function startStream(t: TestContext, waitForHeaders = false) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const retries: string[] = [];
  const requests: AbortSignal[] = [];
  let cancellations = 0;
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const client = new OpenAI({
    apiKey: "test",
    fetch: async (_url, init) => {
      const signal = init!.signal!;
      requests.push(signal);
      if (waitForHeaders) {
        return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          source = stream;
        },
        cancel() {
          cancellations++;
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const manager = new SessionManager({
    projectRoot: process.cwd(),
    createOpenAIClient: () => ({ client, model: "test", thinkingEnabled: false }),
    getResolvedSettings: () => ({ model: "test" }),
    renderMarkdown: (text) => text,
    onAssistantMessage: () => {},
    onLlmRetry: (event) => retries.push(event.error),
  });
  t.after(() => manager.dispose());
  const result = (manager as any).createChatCompletionStream(
    client,
    { model: "test", messages: [] },
    { signal: controller.signal }
  );
  await flush();

  async function advance(ms: number) {
    t.mock.timers.tick(ms);
    await flush();
  }

  async function send(text: string) {
    source.enqueue(new TextEncoder().encode(text));
    await flush();
  }

  async function finish() {
    await send('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n');
    await send('data: {"choices":[],"usage":{"total_tokens":42}}\n\ndata: [DONE]\n\n');
    source.close();
    const response = await result;
    assert.equal(response.choices[0].message.content, "ok");
    assert.equal(response.usage.total_tokens, 42);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    return response;
  }

  async function abort() {
    controller.abort();
    await assert.rejects(result, { name: "AbortError" });
    await flush();
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  }

  return { advance, send, finish, abort, retries, requests, cancellations: () => cancellations };
}

test("SSE heartbeats keep a queued request alive until the first model chunk", async (t) => {
  const stream = await startStream(t);
  for (let i = 0; i < 12; i++) {
    await stream.advance(10_000);
    await stream.send(heartbeat);
  }
  await stream.finish();
  await stream.advance(600_000);
  assert.deepEqual(stream.retries, []);
  assert.equal(stream.requests.length, 1);
  assert.equal(stream.requests[0].aborted, false);
});

test("heartbeats cannot extend the first chunk deadline and the retry gets fresh timers", async (t) => {
  const stream = await startStream(t);
  for (let i = 0; i < 59; i++) {
    await stream.advance(10_000);
    await stream.send(heartbeat);
  }
  await stream.advance(9_999);
  assert.deepEqual(stream.retries, []);
  await stream.advance(1);
  assert.deepEqual(stream.retries, ["Timed out waiting for the first model chunk after 600 seconds."]);
  assert.equal(stream.requests[0].aborted, true);
  assert.equal(stream.cancellations(), 1);
  await stream.advance(1_000);
  assert.equal(stream.requests.length, 2);
  await stream.advance(50_000);
  await stream.send(heartbeat);
  await stream.advance(50_000);
  await stream.finish();
  assert.equal(stream.retries.length, 1);
});

test("waiting for HTTP headers still times out after sixty seconds", async (t) => {
  const stream = await startStream(t, true);
  await stream.advance(60_000);
  assert.deepEqual(stream.retries, [idleError]);
  assert.equal(stream.requests[0].aborted, true);
  await stream.abort();
});

test("a split CRLF comment restarts the idle timer once, incomplete data does not", async (t) => {
  const stream = await startStream(t);
  await stream.send(": keep-");
  await stream.advance(50_000);
  await stream.send("alive\r");
  await stream.send("\n\r\n");
  await stream.advance(50_000);
  await stream.send('data: {"choices":\r\n');
  await stream.advance(9_999);
  assert.deepEqual(stream.retries, []);
  await stream.advance(1);
  assert.deepEqual(stream.retries, [idleError]);
  await stream.abort();
});

test("comments stop extending idle time after the first model chunk", async (t) => {
  const stream = await startStream(t);
  await stream.send(heartbeat + heartbeat + 'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
  await stream.advance(50_000);
  await stream.send(heartbeat);
  await stream.advance(10_000);
  assert.deepEqual(stream.retries, [idleError]);
  await stream.abort();
});

test("reasoning chunks can keep streaming beyond the first chunk deadline", async (t) => {
  const stream = await startStream(t);
  for (let i = 0; i < 13; i++) {
    await stream.advance(50_000);
    await stream.send('data: {"choices":[{"delta":{"reasoning_content":"x"}}]}\n\n');
  }
  const response = await stream.finish();
  assert.equal(response.choices[0].message.reasoning_content, "x".repeat(13));
  assert.deepEqual(stream.retries, []);
});

test("cancelling while queued closes the SSE body immediately without retrying", async (t) => {
  const stream = await startStream(t);
  await stream.send(heartbeat);
  await stream.abort();
  assert.equal(stream.requests[0].aborted, true);
  assert.equal(stream.cancellations(), 1);
  await stream.advance(600_000);
  assert.deepEqual(stream.retries, []);
});

test("a provider HTTP 400 containing a tool name is surfaced without a retry", async (t) => {
  let requests = 0;
  const client = new OpenAI({
    apiKey: "test",
    fetch: async () => {
      requests++;
      return new Response(
        JSON.stringify({ error: { message: 'Invalid tool name "socket"', type: "invalid_request_error" } }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }
      );
    },
  });
  const manager = new SessionManager({
    projectRoot: process.cwd(),
    createOpenAIClient: () => ({ client, model: "test", thinkingEnabled: false }),
    getResolvedSettings: () => ({ model: "test" }),
    renderMarkdown: (text) => text,
    onAssistantMessage: () => {},
    onLlmRetry: () => assert.fail("An invalid request must not be retried"),
  });
  t.after(() => manager.dispose());

  await assert.rejects((manager as any).createChatCompletionStream(client, { model: "test", messages: [] }), {
    status: 400,
    message: /Invalid tool name/,
  });
  assert.equal(requests, 1);
});
