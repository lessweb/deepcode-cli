import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { test, type TestContext } from "node:test";
import React from "react";
import { SessionManager, type SessionMessage } from "@vegamo/deepcode-core";
import App from "../ui/views/App";
import { terminal } from "./terminal-helper";
import { GitFileHistory } from "../../../core/src/common/file-history";
import { McpClient } from "../../../core/src/mcp/mcp-client";
import { createMcpTestServer } from "../../../core/src/tests/mcp-test-server";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

async function harness(
  t: TestContext,
  respond: (messages: SessionMessage[], signal: AbortSignal) => unknown | Promise<unknown>,
  options?: { rows: number; incrementalRendering?: boolean }
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deepcode-session-lifecycle-"));
  const originalEnv = process.env;
  process.env = Object.fromEntries(Object.entries(originalEnv).filter(([key]) => !key.startsWith("DEEPCODE_")));
  t.mock.method(os, "homedir", () => root);
  // File checkpoints spawn synchronous Git commands and are covered by dedicated tests.
  t.mock.method(GitFileHistory.prototype, "ensureSession", () => undefined);
  syncBuiltinESMExports();
  fs.mkdirSync(path.join(root, ".deepcode"));
  fs.writeFileSync(path.join(root, ".deepcode", "settings.json"), JSON.stringify({ statusline: { enabled: false } }));
  const ref: { current?: SessionManager } = {};
  const initMcpServers = SessionManager.prototype.initMcpServers;
  t.mock.method(SessionManager.prototype, "initMcpServers", async function (this: SessionManager) {
    ref.current = this;
    Object.assign(this, {
      createOpenAIClient: () => ({ client: {}, model: "test", thinkingEnabled: false, telemetryEnabled: false }),
      getProjectStorage: () => ({
        projectCode: "test",
        projectDir: path.join(root, "storage"),
        sessionsIndexPath: path.join(root, "storage", "sessions-index.json"),
      }),
      maybeGenerateSessionTitle: () => {},
      requestSessionCompletion: (id: string, signal: AbortSignal) => respond(this.listSessionMessages(id), signal),
    });
  });
  t.mock.method(SessionManager.prototype, "listSkills", async () => []);
  const h = await terminal(t, React.createElement(App, { projectRoot: root }), 100, options);
  const manager = ref.current!;
  t.after(async () => {
    const id = manager.getActiveSessionId();
    if (id && manager.isSessionRunning(id)) {
      manager.interruptSession(id);
      await manager.waitForSessionIdle(id).catch(() => {});
    }
    manager.dispose();
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.restoreAll();
    syncBuiltinESMExports();
    process.env = originalEnv;
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 6 });
  });
  return {
    ...h,
    manager,
    initMcpServers: initMcpServers.bind(manager),
    async submit(text: string) {
      await h.send(text);
      await h.send("\r");
    },
  };
}

for (const [key, input] of [
  ["Esc", "\x1b"],
  ["Ctrl+C", "\x03"],
]) {
  test(key + " interrupts a waiting main agent and all running children", { timeout: 15000 }, async (t) => {
    const workers = new Set<AbortSignal>();
    const started = deferred();
    const resumed = deferred();
    const finish = deferred();
    let mainRequests = 0;
    const h = await harness(t, async (messages, signal) => {
      if (messages.some((message) => message.role === "user" && message.content === "delegate")) {
        mainRequests++;
        if (messages.some((message) => message.meta?.subagentResult))
          return { choices: [{ message: { content: "Resumed summary" } }] };
        if (mainRequests > 1) return { choices: [{ message: { content: "Waiting" } }] };
        const tool_calls = ["first", "second"].map((name) => ({
          id: name,
          type: "function",
          function: { name: "subagent", arguments: JSON.stringify({ name, description: name, prompt: name }) },
        }));
        return { choices: [{ message: { content: "", tool_calls } }] };
      }
      if (messages.at(-1)?.content === "continue now") {
        resumed.resolve();
        await finish.promise;
        return { choices: [{ message: { content: "New answer" } }] };
      }
      workers.add(signal);
      if (workers.size === 2) started.resolve();
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      signal.throwIfAborted();
    });
    await h.submit("delegate");
    const id = h.manager.getActiveSessionId()!;
    await h.manager.waitForSessionIdle(id);
    await started.promise;
    await h.waitForFrame(/status: waiting_for_agent/);
    assert.equal(h.manager.isSessionRunning(id), false);
    if (key === "Ctrl+C") await h.send("unsent draft");
    await h.send(input);
    assert.ok([...workers].every((signal) => signal.aborted));
    await h.manager.waitForAgentTreeIdle(id);
    await h.waitForFrame(/status: interrupted/);
    assert.deepEqual(
      h.manager.listAgentTree(id).map((entry) => entry.status),
      ["interrupted", "interrupted", "interrupted"]
    );
    assert.equal(mainRequests, 2, "child cancellation must not restart the main agent");
    if (key === "Ctrl+C") assert.match(h.frame(), /unsent draft/);
    else {
      await h.submit("/subagents");
      await h.send("\x1b[B");
      await h.send("\r");
      await h.waitForFrame(/🤖 first/);
      await h.submit("continue now");
      await resumed.promise;
      await h.submit("/subagents");
      await h.send("\x1b[A");
      await h.send("\r");
      await h.waitForFrame(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] status: waiting_for_agent/);
      assert.equal(h.manager.getActiveSessionId(), id);
      finish.resolve();
      await h.manager.waitForAgentTreeIdle(id);
      await h.waitForFrame(/status: completed/);
      assert.equal(h.manager.getSession(id)?.assistantReply, "Resumed summary");
      assert.equal(mainRequests, 3);
    }
  });
}

for (const next of ["Use the default settings.", "/continue"]) {
  test(`Esc cancels a real AskUserQuestion session and permits ${next}`, { timeout: 10000 }, async (t) => {
    const requests: SessionMessage[][] = [];
    const h = await harness(t, (messages) => {
      requests.push(messages);
      return {
        choices: [
          {
            message:
              requests.length === 1
                ? {
                    content: "",
                    tool_calls: [
                      {
                        id: "question",
                        type: "function",
                        function: {
                          name: "AskUserQuestion",
                          arguments: JSON.stringify({
                            questions: [{ question: "Which settings?", options: [{ label: "Default" }] }],
                          }),
                        },
                      },
                    ],
                  }
                : { content: "done" },
          },
        ],
      };
    });
    await h.submit("Ask me which settings to use.");
    const id = h.manager.getActiveSessionId()!;
    await h.manager.waitForSessionIdle(id);
    await h.waitForFrame(/Which settings\?/);
    assert.equal(h.manager.getSession(id)?.status, "waiting_for_user");
    h.manager.enqueuePrompt(id, { text: "also keep the existing files" });
    await h.send("\x1b");
    await h.waitForFrame(/Type your message/);
    assert.equal(h.manager.getSession(id)?.status, "interrupted");
    assert.equal(requests.length, 1, "cancelling must not automatically consume queued input");
    await h.submit(next);
    await h.manager.waitForSessionIdle(id);
    await h.waitForFrame(/Type your message/);
    assert.equal(requests.length, 2);
    assert.ok(requests[1].some((message) => message.content === "also keep the existing files"));
    if (next !== "/continue") assert.ok(requests[1].some((message) => message.content === next));
    assert.equal(h.manager.getSession(id)?.status, "completed");
    assert.deepEqual(h.manager.listQueuedMessages(id), []);
  });
}

for (const action of ["/exit", "Ctrl+D twice"] as const) {
  for (const { incrementalRendering, running } of [false, true].flatMap((incrementalRendering) =>
    [false, true].map((running) => ({ incrementalRendering, running }))
  )) {
    const name = `${action} removes the exit notice (incremental=${incrementalRendering}, running=${running})`;
    test(name, { timeout: 15000 }, async (t) => {
      const entered = deferred();
      const cleanup = deferred();
      t.after(() => cleanup.resolve());
      const h = await harness(
        t,
        async (_messages, signal) => {
          entered.resolve();
          await cleanup.promise;
          signal.throwIfAborted();
        },
        { rows: 40, incrementalRendering }
      );
      const screen = h.screen!;
      const contents = () =>
        Array.from({ length: screen.buffer.active.length }, (_, y) =>
          screen.buffer.active.getLine(y)?.translateToString(true)
        ).join("\n");
      // Include direct process output in the same terminal, as in the real CLI.
      t.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => {
        screen.write(chunk);
        return true;
      });
      if (running) {
        await h.submit("keep working");
        // Exiting during prompt preparation can finish before there is any cleanup to wait for.
        await entered.promise;
      }
      if (action === "/exit") await h.submit("/exit");
      else {
        await h.send("\x04");
        await h.send("\x04");
      }
      if (running) assert.match(contents(), /Exiting…/);
      cleanup.resolve();
      await h.waitUntilExit();
      await new Promise<void>((resolve) => screen.write("", resolve));
      assert.doesNotMatch(contents(), /Exiting…/);
      if (action === "/exit") assert.match(contents(), /Goodbye!/);
      if (running) {
        assert.match(contents(), /keep working/);
        assert.match(contents(), /deepcode --resume/);
      }
      assert.equal(h.rawMode(), false);
    });
  }

  test(`${action} aborts the running session and waits for cleanup before exiting`, { timeout: 10000 }, async (t) => {
    const entered = deferred();
    const cleanup = deferred();
    t.after(() => cleanup.resolve());
    let requestSignal!: AbortSignal;
    let requests = 0;
    const h = await harness(t, async (_messages, signal) => {
      requests++;
      requestSignal = signal;
      entered.resolve();
      await cleanup.promise;
      signal.throwIfAborted();
      return { choices: [{ message: { content: "done" } }] };
    });
    await h.submit("keep working");
    await entered.promise;
    const id = h.manager.getActiveSessionId()!;
    h.manager.enqueuePrompt(id, { text: "queued input" });
    const disposedWhileRunning: boolean[] = [];
    const dispose = h.manager.dispose.bind(h.manager);
    t.mock.method(h.manager, "dispose", () => {
      disposedWhileRunning.push(h.manager.isSessionRunning(id));
      dispose();
    });
    if (action === "/exit") await h.submit("/exit");
    else {
      await h.send("\x04");
      assert.equal(requestSignal.aborted, false);
      await h.send("\x04");
    }
    assert.equal(requestSignal.aborted, true);
    assert.equal(h.manager.isSessionRunning(id), true, "execution still owns the lock during cleanup");
    assert.deepEqual(disposedWhileRunning, []);
    assert.match(h.frame(), /Exiting…/);
    cleanup.resolve();
    await h.waitUntilExit();
    assert.ok(disposedWhileRunning.length > 0);
    assert.ok(disposedWhileRunning.every((running) => !running));
    assert.equal(requests, 1, "exiting must not start queued work");
    assert.equal(h.manager.getSession(id)?.status, "interrupted");
    assert.equal(h.rawMode(), false, "exit must restore terminal input mode");
  });

  test(`${action} exits promptly during an unresponsive MCP call`, { timeout: 15000 }, async (t) => {
    const entered = deferred();
    const callTool = McpClient.prototype.callTool;
    let requestSignal: AbortSignal | undefined;
    t.mock.method(
      McpClient.prototype,
      "callTool",
      function (this: McpClient, ...args: Parameters<McpClient["callTool"]>) {
        requestSignal = args[3];
        const result = callTool.apply(this, args);
        entered.resolve();
        return result;
      }
    );
    let requests = 0;
    const h = await harness(t, () => {
      requests++;
      assert.equal(requests, 1, "the MCP call must block further model requests");
      return {
        choices: [
          {
            message: {
              content: "",
              tool_calls: [{ id: "hang", type: "function", function: { name: "mcp__probe__hang", arguments: "{}" } }],
            },
          },
        ],
      };
    });
    await h.initMcpServers({ probe: { command: process.execPath, args: [createMcpTestServer(t)] } });
    assert.equal(h.manager.getMcpStatus()[0]?.status, "ready", JSON.stringify(h.manager.getMcpStatus()));
    await h.submit("call the MCP tool");
    await entered.promise;
    const id = h.manager.getActiveSessionId()!;
    h.manager.enqueuePrompt(id, { text: "queued input" });
    const disposedWhileRunning: boolean[] = [];
    const dispose = h.manager.dispose.bind(h.manager);
    t.mock.method(h.manager, "dispose", () => {
      disposedWhileRunning.push(h.manager.isSessionRunning(id));
      dispose();
    });
    if (action === "/exit") await h.submit("/exit");
    else {
      await h.send("\x04");
      await h.send("\x04");
    }
    await h.waitUntilExit();
    assert.equal(requestSignal?.aborted, true);
    assert.equal(disposedWhileRunning[0], false, "cancellation must finish before exit disposes the manager");
    assert.equal(h.manager.getSession(id)?.status, "interrupted");
    assert.equal(requests, 1);
    assert.equal(h.rawMode(), false);
  });

  test(`${action} exits after five seconds even if execution ignores cancellation`, { timeout: 15000 }, async (t) => {
    const entered = deferred();
    const cleanup = deferred();
    t.after(() => cleanup.resolve());
    let requests = 0;
    const h = await harness(t, async (_messages, signal) => {
      requests++;
      entered.resolve();
      await cleanup.promise;
      signal.throwIfAborted();
    });
    await h.submit("keep working");
    await entered.promise;
    const id = h.manager.getActiveSessionId()!;
    h.manager.enqueuePrompt(id, { text: "queued input" });
    const disposedWhileRunning: boolean[] = [];
    const dispose = h.manager.dispose.bind(h.manager);
    t.mock.method(h.manager, "dispose", () => {
      disposedWhileRunning.push(h.manager.isSessionRunning(id));
      dispose();
    });
    const started = performance.now();
    if (action === "/exit") await h.submit("/exit");
    else {
      await h.send("\x04");
      await h.send("\x04");
    }
    assert.match(h.frame(), /Exiting…/);
    assert.deepEqual(disposedWhileRunning, []);
    await h.waitUntilExit();
    assert.ok(performance.now() - started >= 5_000, "allow five seconds for cleanup");
    assert.ok(performance.now() - started < 8_000, "do not wait indefinitely for execution");
    assert.equal(disposedWhileRunning[0], true);
    assert.equal(requests, 1);
    assert.equal(h.rawMode(), false);
  });
}

test("exit restores the terminal even if resource cleanup throws", { timeout: 5000 }, async (t) => {
  const h = await harness(t, () => ({ choices: [{ message: { content: "done" } }] }));
  assert.equal(h.rawMode(), true);
  const mocked = t.mock.method(h.manager, "dispose", () => {
    throw new Error("cleanup failed");
  });
  try {
    await h.submit("/exit");
    await h.waitUntilExit();
    assert.equal(h.rawMode(), false);
  } finally {
    mocked.mock.restore();
  }
});

test("exit restores the terminal even if printing the summary throws", { timeout: 5000 }, async (t) => {
  const h = await harness(t, () => ({ choices: [{ message: { content: "done" } }] }));
  const write = process.stdout.write;
  let failed = false;
  const mocked = t.mock.method(process.stdout, "write", function (...args: Parameters<typeof write>) {
    if (typeof args[0] === "string" && args[0].includes("Goodbye!")) {
      failed = true;
      throw new Error("output failed");
    }
    return write.apply(process.stdout, args);
  });
  try {
    await h.submit("/exit");
    await h.waitUntilExit();
    assert.equal(failed, true);
    assert.equal(h.rawMode(), false);
  } finally {
    mocked.mock.restore();
  }
});

test("a streaming answer shows the latest screen and commits the full answer once", async (t) => {
  const finish = deferred();
  t.after(() => finish.resolve());
  const content = ["# AnswerStart", ...Array.from({ length: 60 }, (_, i) => "line " + i), "AnswerEnd"].join("\n");
  const h = await harness(
    t,
    async () => {
      await finish.promise;
      return { choices: [{ message: { content } }] };
    },
    { rows: 24 }
  );
  await h.submit("write a long answer");
  const sessionId = h.manager.getActiveSessionId()!;
  const progress = {
    sessionId,
    requestId: "request",
    startedAt: new Date(Date.now() - 5000).toISOString(),
    estimatedTokens: 600,
    formattedTokens: "600",
    previewText: "duplicate",
    streamingContent: content,
  };
  const transcript = () => {
    const buffer = h.screen!.buffer.active;
    return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true)).join("\n");
  };
  (h.manager as any).onLlmStreamProgress({ ...progress, phase: "update" });
  await h.send("");
  assert.match(transcript(), /AnswerEnd/);
  assert.doesNotMatch(transcript(), /AnswerStart|duplicate/);
  await h.resize(84, 20);
  assert.match(transcript(), /AnswerEnd/);
  assert.doesNotMatch(transcript(), /AnswerStart|duplicate/);
  (h.manager as any).onLlmStreamProgress({ ...progress, phase: "end" });
  await h.send("");
  assert.match(transcript(), /AnswerEnd/);
  finish.resolve();
  await h.manager.waitForSessionIdle(sessionId);
  await h.send("");
  assert.equal(transcript().match(/AnswerStart/g)?.length, 1);
  assert.equal(transcript().match(/AnswerEnd/g)?.length, 1);
});
