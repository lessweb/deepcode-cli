import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import React from "react";
import { render } from "ink";
import { stripTerminalControls } from "./terminal-output";
import { StatusPanel } from "../ui/views/StatusPanel";
import { extractSessionStatusUsage, hasSessionStats } from "../ui/core/session-status";

test("status usage prefers positive cached detail tokens and computes uncached input", () => {
  assert.deepEqual(
    extractSessionStatusUsage({
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      prompt_cache_hit_tokens: 0,
      prompt_tokens_details: { cached_tokens: 60 },
    }),
    { promptTokens: 40, cachedInputTokens: 60, outputTokens: 20 }
  );
});

test("empty historical stats are hidden while recorded stats are shown", () => {
  assert.equal(hasSessionStats(undefined), false);
  assert.equal(
    hasSessionStats({
      turns: 0,
      steps: 0,
      llmTimeMs: 0,
      decodeTimeMs: 0,
      ttftMs: 0,
      ttftCount: 0,
      toolTimeMs: 0,
      outputTokens: 0,
    }),
    false
  );
  assert.equal(
    hasSessionStats({
      turns: 1,
      steps: 1,
      llmTimeMs: 100,
      decodeTimeMs: 50,
      ttftMs: 20,
      ttftCount: 1,
      toolTimeMs: 0,
      outputTokens: 5,
    }),
    true
  );
});

test("status panel renders sections and close hint", async (t) => {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let outputText = "";
  const stdout = Object.assign(
    new Writable({
      write(chunk, _encoding, callback) {
        outputText += chunk.toString();
        callback();
      },
    }),
    { isTTY: true, columns: 80, rows: 24 }
  );
  const app = render(
    React.createElement(StatusPanel, {
      width: 80,
      title: "Deep Code",
      version: "1.2.3",
      model: "model",
      reasoningEffort: "high",
      directory: "/tmp/project",
      permissions: "allowAll",
      sessionTitle: "Example session",
      session: "session-id",
      usage: { promptTokens: 40, cachedInputTokens: 60, outputTokens: 20 },
      activity: {
        turns: 1,
        steps: 1,
        llmTimeMs: 1000,
        decodeTimeMs: 500,
        ttftMs: 200,
        ttftCount: 1,
        toolTimeMs: 100,
        outputTokens: 20,
      },
    }),
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    }
  );
  t.after(() => {
    app.unmount();
    app.cleanup();
  });
  await setTimeout(0);
  await app.waitUntilRenderFlush();
  const frame = stripTerminalControls(outputText);
  const valueColumn = (value: string): number => {
    const line = frame.split("\n").find((candidate) => candidate.includes(value));
    assert.ok(line, `missing rendered value: ${value}`);
    return line.indexOf(value);
  };
  assert.doesNotMatch(frame, /Status\n/);
  assert.match(frame, /Session statistics/);
  assert.match(frame, /session-id/);
  assert.match(frame, /LLM time\s+1s/);
  assert.match(frame, /Tokens per second \(TPS\)\s+40 tok\/s/);
  assert.match(frame, /Token usage/);
  assert.match(frame, /Token usage\s+120/);
  assert.match(frame, /Uncached input\s+40/);
  assert.match(frame, /Cached input\s+60/);
  assert.match(frame, /Output\s+20/);
  assert.match(frame, /40 tok\/s/);
  assert.match(frame, /Esc to close/);
  assert.equal(valueColumn("model"), valueColumn("1s"));
  assert.equal(valueColumn("1 turns 1 steps"), valueColumn("120"));
});
