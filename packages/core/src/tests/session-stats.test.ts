import assert from "node:assert/strict";
import { test } from "node:test";
import { addCompletionStats } from "../session";

const emptyStats = {
  turns: 0,
  steps: 0,
  llmTimeMs: 0,
  decodeTimeMs: 0,
  ttftMs: 0,
  ttftCount: 0,
  toolTimeMs: 0,
  outputTokens: 0,
};

test("main completion stats keep timing and output usage paired", () => {
  assert.deepEqual(
    addCompletionStats(
      emptyStats,
      { llmTimeMs: 1500, ttftMs: 250, decodeTimeMs: 1250 },
      { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      300
    ),
    {
      turns: 0,
      steps: 1,
      llmTimeMs: 1500,
      decodeTimeMs: 1250,
      ttftMs: 250,
      ttftCount: 1,
      toolTimeMs: 300,
      outputTokens: 20,
    }
  );
});

test("completion timing without usage does not create TPS input", () => {
  assert.deepEqual(addCompletionStats(emptyStats, { llmTimeMs: 500, ttftMs: 100, decodeTimeMs: 400 }, null), {
    ...emptyStats,
    steps: 1,
    llmTimeMs: 500,
    ttftMs: 100,
    ttftCount: 1,
  });
});
