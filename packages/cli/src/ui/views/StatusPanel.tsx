import React from "react";
import { Box, Text, useInput } from "ink";
import type { SessionStats } from "@vegamo/deepcode-core";
import type { SessionStatusUsage } from "../core/session-status";

const RULE = "─";
const THEME_COLOR = "#229ac3";
type StatusRow = { label: string; value: string };

export type StatusUsage = SessionStatusUsage;

export type StatusPanelProps = {
  width: number;
  title?: string;
  version?: string;
  model: string;
  reasoningEffort?: string;
  directory: string;
  permissions: string;
  sessionTitle?: string | null;
  session?: string | null;
  usage?: StatusUsage;
  activity?: Partial<SessionStats>;
  onCancel?: () => void;
};

function formatNumber(value: number | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? new Intl.NumberFormat("en-US").format(value) : "0";
}

function formatTokenCount(value: number | undefined): string {
  return formatNumber(value);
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

function valueOrDash(value: string | null | undefined): string {
  return value && value.trim() ? value : "—";
}

function Rule({ width }: { width: number }): React.ReactElement {
  return <Text dimColor>{RULE.repeat(Math.max(1, width))}</Text>;
}

function Row({
  label,
  value,
  width,
  labelWidth,
}: {
  label: string;
  value: string;
  width: number;
  labelWidth: number;
}): React.ReactElement {
  const resolvedLabelWidth = Math.min(labelWidth, Math.max(1, width - 2));
  const valueWidth = Math.max(1, width - resolvedLabelWidth - 1);
  return (
    <Box width={width}>
      <Box width={resolvedLabelWidth} marginRight={1}>
        <Text dimColor wrap="truncate-end">
          {label}
        </Text>
      </Box>
      <Box width={valueWidth}>
        <Text wrap="truncate-end">{value}</Text>
      </Box>
    </Box>
  );
}

function Section({
  width,
  title,
  titleValue,
  rows,
  labelWidth,
}: {
  width: number;
  title?: string;
  titleValue?: string;
  rows: StatusRow[];
  labelWidth: number;
}): React.ReactElement {
  const resolvedLabelWidth = Math.min(labelWidth, Math.max(1, width - 2));
  const valueWidth = Math.max(1, width - resolvedLabelWidth - 1);
  return (
    <Box flexDirection="column" width={width}>
      {title ? (
        <Box width={width}>
          <Box width={resolvedLabelWidth} marginRight={1}>
            <Text bold color={THEME_COLOR} wrap="truncate-end">
              {title}
            </Text>
          </Box>
          {titleValue ? (
            <Box width={valueWidth}>
              <Text dimColor wrap="truncate-end">
                {titleValue}
              </Text>
            </Box>
          ) : null}
        </Box>
      ) : null}
      <Rule width={width} />
      {rows.map((row) => (
        <Row key={row.label} width={width} labelWidth={labelWidth} {...row} />
      ))}
    </Box>
  );
}

function buildUsageRows(usage: StatusUsage | undefined): StatusRow[] {
  if (!usage) return [];
  const prompt = Math.max(0, usage.promptTokens ?? 0);
  const cached = Math.max(0, usage.cachedInputTokens ?? 0);
  const output = Math.max(0, usage.outputTokens ?? 0);
  const input = prompt + cached;
  const cacheHit = input > 0 ? formatPercent(cached / input) : null;
  return [
    ...(cacheHit ? [{ label: "Cache hit", value: cacheHit }] : []),
    { label: "Uncached input", value: formatTokenCount(prompt) },
    ...(cached > 0 ? [{ label: "Cached input", value: formatTokenCount(cached) }] : []),
    { label: "Output", value: formatTokenCount(output) },
  ];
}

function buildActivityRows(activity: Partial<SessionStats> | undefined): StatusRow[] {
  if (!activity) return [];
  const rows: StatusRow[] = [];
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

function getSharedLabelWidth(width: number, rows: StatusRow[]): number {
  const preferredWidth = Math.max(1, ...rows.map((row) => row.label.length)) + 2;
  const minimumValueWidth = Math.max(1, Math.floor(width * 0.45));
  const maximumLabelWidth = Math.max(1, width - minimumValueWidth - 1);
  return Math.min(preferredWidth, maximumLabelWidth);
}

export const StatusPanel = React.memo(function StatusPanel({
  width,
  title = "Deep Code",
  version,
  model,
  reasoningEffort,
  directory,
  permissions,
  sessionTitle,
  session,
  usage,
  activity,
  onCancel,
}: StatusPanelProps): React.ReactElement {
  useInput((input, key) => {
    if (key.escape || (key.ctrl && (input === "c" || input === "C"))) onCancel?.();
  });
  const outerWidth = Math.max(10, width - 2);
  const panelWidth = Math.max(4, outerWidth - 4);
  const modelValue = reasoningEffort ? `${model} (thinking ${reasoningEffort})` : model;
  const activityRows = buildActivityRows(activity);
  const usageRows = buildUsageRows(usage);
  const statusRows: StatusRow[] = [
    { label: "Model", value: valueOrDash(modelValue) },
    { label: "Directory", value: valueOrDash(directory) },
    { label: "Permissions", value: valueOrDash(permissions) },
    { label: "Session", value: valueOrDash(session ?? "none") },
    { label: "Title", value: valueOrDash(sessionTitle) },
  ];
  const labelWidth = getSharedLabelWidth(panelWidth, [...statusRows, ...activityRows, ...usageRows]);
  const activityTitleValue = activity
    ? `${formatNumber(activity.turns)} turns ${formatNumber(activity.steps)} steps`
    : undefined;
  const usageTotal = usage
    ? Math.max(0, usage.promptTokens ?? 0) +
      Math.max(0, usage.cachedInputTokens ?? 0) +
      Math.max(0, usage.outputTokens ?? 0)
    : undefined;

  return (
    <Box flexDirection="column" width={outerWidth} marginLeft={1} paddingX={1} borderStyle="round" borderDimColor>
      <Box width={panelWidth}>
        <Text color={THEME_COLOR} bold wrap="truncate-end">
          {title}
          {version ? <Text dimColor>{` (v${version.replace(/^v/i, "")})`}</Text> : null}
        </Text>
      </Box>
      <Section width={panelWidth} labelWidth={labelWidth} rows={statusRows} />
      {activityRows.length > 0 ? (
        <Box marginTop={1} width={panelWidth}>
          <Section
            width={panelWidth}
            title="Session statistics"
            titleValue={activityTitleValue}
            rows={activityRows}
            labelWidth={labelWidth}
          />
        </Box>
      ) : null}
      {usageRows.length > 0 ? (
        <Box marginTop={1} width={panelWidth}>
          <Section
            width={panelWidth}
            title="Token usage"
            titleValue={usageTotal === undefined ? undefined : formatTokenCount(usageTotal)}
            rows={usageRows}
            labelWidth={labelWidth}
          />
        </Box>
      ) : null}
      <Box width={panelWidth} marginTop={1}>
        <Text dimColor wrap="truncate-end">
          Esc to close
        </Text>
      </Box>
    </Box>
  );
});
