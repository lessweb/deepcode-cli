import React from "react";
import { Box, Text, useInput } from "ink";

const INDENT = 2;
const RULE = "─";

export type StatusUsage = {
  promptTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
};

export type StatusActivity = {
  turns?: number;
  steps?: number;
  llmTimeMs?: number;
  toolTimeMs?: number;
  ttftMs?: number;
  ttftCount?: number;
  outputTokens?: number;
  decodeTimeMs?: number;
};

export type StatusPanelProps = {
  width: number;
  model: string;
  directory: string;
  permissions: string;
  session?: string | null;
  usage?: StatusUsage;
  activity?: StatusActivity;
  onCancel?: () => void;
};

function formatNumber(value: number | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? new Intl.NumberFormat("en-US").format(value) : "0";
}

function formatTokens(value: number | undefined): string {
  return `${formatNumber(value)} tok`;
}

function formatDuration(value: number | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "0s";
  const seconds = value / 1000;
  if (seconds < 60) return `${Number(seconds.toFixed(1))}s`;
  const rounded = Math.round(seconds);
  return `${Math.floor(rounded / 60)}m${rounded % 60}s`;
}

function formatPercent(value: number | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return `${Math.round(Math.min(1, value) * 100)}%`;
}

function valueOrDash(value: string | undefined): string {
  return value && value.trim() ? value : "—";
}

function Rule({ width }: { width: number }): React.ReactElement {
  return <Text dimColor>{RULE.repeat(Math.max(1, width - INDENT * 2))}</Text>;
}

function Row({ label, value }: { label: string; value: string }): React.ReactElement {
  return (
    <Box justifyContent="space-between" width="100%">
      <Text dimColor>{label}</Text>
      <Text>{value}</Text>
    </Box>
  );
}

function Section({
  width,
  title,
  titleValue,
  rows,
}: {
  width: number;
  title: string;
  titleValue?: string;
  rows: Array<{ label: string; value: string }>;
}): React.ReactElement {
  return (
    <Box flexDirection="column" width={width}>
      <Box justifyContent="space-between">
        <Text bold>{title}</Text>
        {titleValue ? <Text>{titleValue}</Text> : null}
      </Box>
      <Rule width={width} />
      {rows.map((row) => (
        <Row key={row.label} {...row} />
      ))}
    </Box>
  );
}

function buildUsageRows(usage: StatusUsage | undefined): Array<{ label: string; value: string }> {
  if (!usage) return [];
  const prompt = Math.max(0, usage.promptTokens ?? 0);
  const cached = Math.max(0, usage.cachedInputTokens ?? 0);
  const output = Math.max(0, usage.outputTokens ?? 0);
  const input = prompt + cached;
  const cacheHit = input > 0 ? formatPercent(cached / input) : null;
  return [
    ...(cacheHit ? [{ label: "Cache hit", value: cacheHit }] : []),
    { label: "Uncached input", value: formatTokens(prompt) },
    ...(cached > 0 ? [{ label: "Cached input", value: formatTokens(cached) }] : []),
    { label: "Output", value: formatTokens(output) },
  ];
}

function buildActivityRows(activity: StatusActivity | undefined): Array<{ label: string; value: string }> {
  if (!activity) return [];
  const rows: Array<{ label: string; value: string }> = [];
  if (activity.llmTimeMs !== undefined) rows.push({ label: "LLM time", value: formatDuration(activity.llmTimeMs) });
  if (activity.toolTimeMs !== undefined) rows.push({ label: "Tool time", value: formatDuration(activity.toolTimeMs) });
  if (activity.ttftMs !== undefined && (activity.ttftCount ?? 0) > 0) {
    rows.push({
      label: "Avg time to first token (TTFT)",
      value: formatDuration(activity.ttftMs / (activity.ttftCount ?? 1)),
    });
  }
  if (activity.decodeTimeMs !== undefined && activity.outputTokens !== undefined) {
    const tokens = activity.outputTokens ?? 0;
    const seconds = activity.decodeTimeMs / 1000;
    if (seconds > 0 && tokens > 0) {
      rows.push({ label: "Tokens per second (TPS)", value: `${Math.round(tokens / seconds)} tok/s` });
    }
  }
  return rows;
}

export const StatusPanel = React.memo(function StatusPanel({
  width,
  model,
  directory,
  permissions,
  session,
  usage,
  activity,
  onCancel,
}: StatusPanelProps): React.ReactElement {
  useInput((input, key) => {
    if (key.escape || (key.ctrl && (input === "c" || input === "C"))) onCancel?.();
  });
  const panelWidth = Math.max(1, width - INDENT * 2);
  const activityRows = buildActivityRows(activity);
  const usageRows = buildUsageRows(usage);
  const activityTitleValue = activity
    ? `${formatNumber(activity.turns)} turns ${formatNumber(activity.steps)} steps`
    : undefined;
  const usageTotal = usage
    ? Math.max(0, usage.promptTokens ?? 0) +
      Math.max(0, usage.cachedInputTokens ?? 0) +
      Math.max(0, usage.outputTokens ?? 0)
    : undefined;

  return (
    <Box flexDirection="column" width={width} paddingLeft={INDENT}>
      <Section
        width={panelWidth}
        title="Status"
        rows={[
          { label: "Model", value: valueOrDash(model) },
          { label: "Directory", value: valueOrDash(directory) },
          { label: "Permissions", value: valueOrDash(permissions) },
          { label: "Session", value: valueOrDash(session ?? "none") },
        ]}
      />
      {activityRows.length > 0 ? (
        <Box marginTop={1}>
          <Section width={panelWidth} title="Session statistics" titleValue={activityTitleValue} rows={activityRows} />
        </Box>
      ) : null}
      {usageRows.length > 0 ? (
        <Box marginTop={1}>
          <Section
            width={panelWidth}
            title="Token usage"
            titleValue={usageTotal === undefined ? undefined : formatTokens(usageTotal)}
            rows={usageRows}
          />
        </Box>
      ) : null}
    </Box>
  );
});
