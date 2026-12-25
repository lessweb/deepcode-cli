import type { ModelUsage, SessionStats } from "@vegamo/deepcode-core";

export type SessionStatusUsage = {
  promptTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
};

export function extractSessionStatusUsage(usage: ModelUsage | null | undefined): SessionStatusUsage | undefined {
  if (!usage) return undefined;
  const promptTokens = typeof usage.prompt_tokens === "number" ? Math.max(0, usage.prompt_tokens) : 0;
  const detailsCached = usage.prompt_tokens_details?.cached_tokens;
  const directCached = usage.prompt_cache_hit_tokens;
  const cachedInputTokens =
    typeof detailsCached === "number" && detailsCached > 0
      ? detailsCached
      : typeof directCached === "number"
        ? Math.max(0, directCached)
        : 0;
  return {
    promptTokens: Math.max(0, promptTokens - cachedInputTokens),
    cachedInputTokens,
    outputTokens: typeof usage.completion_tokens === "number" ? Math.max(0, usage.completion_tokens) : 0,
  };
}

export function hasSessionStats(stats: SessionStats | undefined): boolean {
  if (!stats) return false;
  return (
    stats.turns > 0 ||
    stats.steps > 0 ||
    stats.llmTimeMs > 0 ||
    stats.decodeTimeMs > 0 ||
    stats.ttftMs > 0 ||
    stats.toolTimeMs > 0 ||
    stats.outputTokens > 0
  );
}
