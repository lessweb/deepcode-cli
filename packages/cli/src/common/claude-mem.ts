import { createHash } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import * as path from "node:path";
import type { McpServerConfig } from "@vegamo/deepcode-core";

export const CLAUDE_MEM_DEFAULT_URL = "http://127.0.0.1:37777";
export const CLAUDE_MEM_USER_AGENT = "claude-mem-deepcode-cli/0.1.0";
export const CLAUDE_MEM_MAX_RESPONSE_BYTES = 1024 * 1024;
export const CLAUDE_MEM_DEFAULT_TIMEOUT_MS = 10_000;

export const CLAUDE_MEM_STDIO_MCP_CONFIG: McpServerConfig = {
  type: "stdio",
  command: "npx",
  args: ["-y", "claude-mem@17.18.1", "mcp"],
};

export const CLAUDE_MEM_HOSTED_MCP_CONFIG: McpServerConfig = {
  type: "http",
  url: "https://cmem.ai/api/mcp",
};

export interface ClaudeMemMcpPresets {
  stdio: {
    name: string;
    config: McpServerConfig;
    installCommand: string;
    requirements: string;
    requiresApiKey: boolean;
  };
  hosted: {
    name: string;
    config: McpServerConfig;
    authMode: "oauth2-pkce-dcr";
    oauthRegisterUrl: string;
    requiresStaticApiKey: boolean;
  };
}

export function getClaudeMemStdioMcpConfig(): McpServerConfig {
  return {
    type: "stdio",
    command: "npx",
    args: ["-y", "claude-mem@17.18.1", "mcp"],
  };
}

export function getClaudeMemHostedMcpConfig(): McpServerConfig {
  return {
    type: "http",
    url: "https://cmem.ai/api/mcp",
  };
}

export function getClaudeMemMcpPresets(): ClaudeMemMcpPresets {
  return {
    stdio: {
      name: "claude-mem",
      config: getClaudeMemStdioMcpConfig(),
      installCommand: "npx claude-mem install",
      requirements: "Node ^20.19.0 || >=22.12.0 and Bun >=1.2.16",
      requiresApiKey: false,
    },
    hosted: {
      name: "claude-mem-hosted",
      config: getClaudeMemHostedMcpConfig(),
      authMode: "oauth2-pkce-dcr",
      oauthRegisterUrl: "https://cmem.ai/oauth/register",
      requiresStaticApiKey: false,
    },
  };
}

export interface ClaudeMemClientConfig {
  enabled?: boolean;
  baseUrl?: string;
  allowRemote?: boolean;
  allowSave?: boolean;
  project?: string;
  workspaceDir?: string;
  token?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface ClaudeMemRecord {
  project?: unknown;
  [key: string]: unknown;
}

export interface ClaudeMemResult<T> {
  ok: boolean;
  offline: boolean;
  disabled?: boolean;
  status?: number;
  error?: string;
  data?: T;
}

export interface ClaudeMemSearchParams {
  project?: string;
  query?: string;
  obsType?: string;
  resultType?: string;
  limit?: number;
  offset?: number;
}

export interface ClaudeMemSearchResult {
  observations: ClaudeMemRecord[];
  sessions: ClaudeMemRecord[];
  prompts: ClaudeMemRecord[];
  results: ClaudeMemRecord[];
  totalResults: number;
}

export interface ClaudeMemSemanticParams {
  project?: string;
  query: string;
  limit?: number;
}

export interface ClaudeMemSemanticResult extends ClaudeMemSearchResult {
  fallback: boolean;
}

export interface ClaudeMemTimelineParams {
  project?: string;
  anchor?: number | string;
  query?: string;
  depthBefore?: number;
  depthAfter?: number;
}

export interface ClaudeMemTimelineResult {
  observationIds: number[];
  observations: ClaudeMemRecord[];
  rawText?: string;
}

export interface ClaudeMemBatchParams {
  project?: string;
  ids: Array<number | string>;
}

export interface ClaudeMemSaveParams {
  project?: string;
  text: string;
  title?: string;
  metadata?: Record<string, unknown>;
  allowSave?: boolean;
}

export interface ClaudeMemSaveResult {
  saved: boolean;
  id?: string | number;
}

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_REQUEST_HEADERS = new Set(["origin", "referer"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isAsciiWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

export function deriveClaudeMemProject(workspaceDir: string): string {
  if (typeof workspaceDir !== "string" || CONTROL_CHARS_RE.test(workspaceDir)) {
    throw new Error("Claude-Mem workspaceDir must be a valid path without control characters");
  }
  const trimmed = workspaceDir.trim();
  if (!trimmed) {
    throw new Error("Claude-Mem workspaceDir must not be empty");
  }
  const normalized = path.posix.normalize(trimmed.replaceAll("\\", "/")).replace(/\/+$/, "") || "/";
  const base = path.posix.basename(normalized).replace(/[^A-Za-z0-9._-]/g, "-") || "workspace";
  const hash8 = createHash("sha256").update(normalized).digest("hex").slice(0, 8);
  return `${base}-${hash8}`;
}

export function validateClaudeMemProject(project: unknown, lockedProject?: string): string {
  if (typeof project !== "string" || CONTROL_CHARS_RE.test(project)) {
    throw new Error("Claude-Mem project must be a non-empty string without control characters");
  }
  const trimmed = project.trim();
  if (!trimmed) {
    throw new Error("Claude-Mem project must not be empty");
  }
  if (lockedProject !== undefined && trimmed !== lockedProject) {
    throw new Error("Claude-Mem project does not match the configured project lock");
  }
  return trimmed;
}

function isIpv4Loopback(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  return nums[0] === 127;
}

function isIpv6Loopback(rawHost: string): boolean {
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const lower = host.toLowerCase();
  if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") return true;

  if (lower.startsWith("::ffff:")) {
    const tail = lower.slice("::ffff:".length);
    if (isIpv4Loopback(tail)) return true;
    const hexParts = tail.split(":");
    if (hexParts.length === 2 && hexParts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) {
      const hi = Number.parseInt(hexParts[0]!, 16);
      return hi >> 8 === 127;
    }
  }
  if (lower.startsWith("0:0:0:0:0:ffff:")) {
    const tail = lower.slice("0:0:0:0:0:ffff:".length);
    if (isIpv4Loopback(tail)) return true;
    const hexParts = tail.split(":");
    if (hexParts.length === 2 && hexParts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) {
      const hi = Number.parseInt(hexParts[0]!, 16);
      return hi >> 8 === 127;
    }
  }
  return false;
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  if (!lower) return false;
  if (lower === "localhost") return true;
  return isIpv4Loopback(lower) || isIpv6Loopback(lower);
}

export function validateClaudeMemWorkerUrl(
  rawUrl = CLAUDE_MEM_DEFAULT_URL,
  options: { allowRemote?: boolean; token?: string } = {}
): URL {
  if (typeof rawUrl !== "string" || CONTROL_CHARS_RE.test(rawUrl)) {
    throw new Error("Claude-Mem worker URL contains invalid control characters");
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Claude-Mem worker URL must not be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Claude-Mem worker URL is invalid");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Claude-Mem worker URL must use http:// or https://");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Claude-Mem worker URL must not embed credentials");
  }
  if (!parsed.hostname) {
    throw new Error("Claude-Mem worker URL is missing a hostname");
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    if (!options.allowRemote) {
      throw new Error("Claude-Mem worker URL must be a loopback address unless allowRemote is true");
    }
    if (parsed.protocol !== "https:") {
      throw new Error("Remote Claude-Mem worker URLs require https://");
    }
  }
  return parsed;
}

function validateOptionalToken(token: string | undefined): string | undefined {
  if (token === undefined) return undefined;
  if (typeof token !== "string" || CONTROL_CHARS_RE.test(token)) {
    throw new Error("Claude-Mem token contains invalid control characters");
  }
  const trimmed = token.trim();
  return trimmed || undefined;
}

function matchesIgnoreCaseAt(input: string, index: number, lowerAscii: string): boolean {
  if (index + lowerAscii.length > input.length) return false;
  for (let i = 0; i < lowerAscii.length; i += 1) {
    const code = input.charCodeAt(index + i);
    const lowerCode = code >= 65 && code <= 90 ? code + 32 : code;
    if (lowerCode !== lowerAscii.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Linear-time quote-aware `<private>...</private>` scrubber.
 * Handles nested tags innermost-first, `<` / `>` inside single/double-quoted attributes,
 * stray `</private>` normalization, unclosed `<private...` to EOF, and fails closed
 * (returns `{ text: "", ok: false }`) if the step budget is ever exceeded.
 */
export function stripPrivateTags(input: string, options: { maxSteps?: number } = {}): { text: string; ok: boolean } {
  if (typeof input !== "string") return { text: "", ok: false };
  const len = input.length;
  if (len === 0) return { text: "", ok: true };

  const maxSteps = options.maxSteps ?? len * 4 + 64;
  let steps = 0;
  const chunks: string[] = [];
  let keepStart = 0;
  let depth = 0;
  let cursor = 0;

  while (cursor < len) {
    if (++steps > maxSteps) {
      return { text: "", ok: false };
    }

    const lt = input.indexOf("<", cursor);
    if (lt === -1) {
      break;
    }

    const nextCode = lt + 1 < len ? input.charCodeAt(lt + 1) : 0;
    // Closing tag: </private ...> ('/' === 47)
    if (nextCode === 47 && matchesIgnoreCaseAt(input, lt + 2, "private")) {
      const afterName = lt + 9;
      const nextChar = afterName < len ? input[afterName]! : "";
      if (nextChar === ">" || isAsciiWhitespace(nextChar)) {
        let pos = afterName;
        let quote: '"' | "'" | null = null;
        let closed = false;
        while (pos < len) {
          if (++steps > maxSteps) return { text: "", ok: false };
          const ch = input[pos]!;
          if (quote !== null) {
            if (ch === quote) {
              quote = null;
            }
            pos += 1;
          } else if (ch === '"' || ch === "'") {
            quote = ch;
            pos += 1;
          } else if (ch === ">") {
            closed = true;
            pos += 1;
            break;
          } else if (ch === "<") {
            break;
          } else {
            pos += 1;
          }
        }
        if (closed) {
          if (depth > 0) {
            depth -= 1;
            if (depth === 0) {
              keepStart = pos;
            }
          } else {
            if (keepStart !== -1 && lt > keepStart) {
              chunks.push(input.slice(keepStart, lt));
            }
            keepStart = pos;
          }
          cursor = pos;
          continue;
        }
        cursor = pos;
        continue;
      }
    }

    // Opening tag: <private ...> ('p' === 112, 'P' === 80)
    if ((nextCode === 112 || nextCode === 80) && matchesIgnoreCaseAt(input, lt + 1, "private")) {
      const afterName = lt + 8;
      const nextChar = afterName < len ? input[afterName]! : "";
      if (afterName === len || nextChar === ">" || nextChar === "/" || isAsciiWhitespace(nextChar)) {
        let pos = afterName;
        let quote: '"' | "'" | null = null;
        let closed = false;
        let hitUnquotedLt = false;
        let prevNonSpace = "";

        while (pos < len) {
          if (++steps > maxSteps) return { text: "", ok: false };
          const ch = input[pos]!;
          if (quote !== null) {
            if (ch === quote) {
              quote = null;
            }
            pos += 1;
          } else if (ch === '"' || ch === "'") {
            quote = ch;
            prevNonSpace = ch;
            pos += 1;
          } else if (ch === ">") {
            closed = true;
            pos += 1;
            break;
          } else if (ch === "<") {
            hitUnquotedLt = true;
            break;
          } else {
            if (!isAsciiWhitespace(ch)) prevNonSpace = ch;
            pos += 1;
          }
        }

        if (closed) {
          if (depth === 0 && keepStart !== -1 && lt > keepStart) {
            chunks.push(input.slice(keepStart, lt));
          }
          if (prevNonSpace !== "/") {
            depth += 1;
            keepStart = -1;
          } else if (depth === 0) {
            keepStart = pos;
          }
          cursor = pos;
          continue;
        }

        if (!hitUnquotedLt) {
          if (depth === 0 && keepStart !== -1 && lt > keepStart) {
            chunks.push(input.slice(keepStart, lt));
          }
          keepStart = -1;
          cursor = len;
          break;
        }

        cursor = pos;
        continue;
      }
    }

    cursor = lt + 1;
  }

  if (depth === 0 && keepStart !== -1) {
    if (chunks.length === 0) {
      return { text: keepStart === 0 ? input : input.slice(keepStart), ok: true };
    }
    if (keepStart < len) {
      chunks.push(input.slice(keepStart));
    }
  }

  return { text: chunks.join(""), ok: true };
}

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi, "[REDACTED_PEM]"],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/gi, "[REDACTED_PEM]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "[REDACTED]"],
  [/(?<![A-Za-z0-9])sk-(?:proj-|ant-[a-z0-9]+-|live-|test-)?[A-Za-z0-9_-]{8,}(?![A-Za-z0-9])/gi, "[REDACTED]"],
  [/(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{12,}(?![A-Za-z0-9])/gi, "[REDACTED]"],
  [/(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9_]{8,}(?![A-Za-z0-9])/gi, "[REDACTED]"],
  [/(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{12,}(?![A-Za-z0-9])/gi, "[REDACTED]"],
  [/(?<![A-Za-z0-9])AKIA[A-Z0-9]{12,}(?![A-Za-z0-9])/gi, "[REDACTED]"],
  [/(?<![A-Za-z0-9])xox[bpas]-[A-Za-z0-9-]{8,}(?![A-Za-z0-9])/gi, "[REDACTED]"],
];

export function redactClaudeMemSecrets(text: string): string {
  let result = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

export function sanitizeClaudeMemText(
  text: string,
  options: { maxSteps?: number } = {}
): { text: string; ok: boolean } {
  const scrubbed = stripPrivateTags(text, options);
  if (!scrubbed.ok) return { text: "", ok: false };
  return { text: redactClaudeMemSecrets(scrubbed.text), ok: true };
}

function sanitizeMetadataValue(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
  options: { maxSteps?: number }
): { value: unknown; ok: boolean } {
  if (depth > 32) return { value: "[TRUNCATED]", ok: true };
  if (typeof value === "string") {
    const cleaned = sanitizeClaudeMemText(value, options);
    return cleaned.ok ? { value: cleaned.text, ok: true } : { value: undefined, ok: false };
  }
  if (value === null || typeof value !== "object") {
    return { value, ok: true };
  }
  if (seen.has(value)) return { value: "[CIRCULAR]", ok: true };
  seen.add(value);

  if (Array.isArray(value)) {
    const next: unknown[] = [];
    for (const item of value) {
      const cleaned = sanitizeMetadataValue(item, seen, depth + 1, options);
      if (!cleaned.ok) return { value: undefined, ok: false };
      next.push(cleaned.value);
    }
    return { value: next, ok: true };
  }

  const out: Record<string, unknown> = {};
  for (const [rawKey, rawVal] of Object.entries(value)) {
    const cleanedKey = sanitizeClaudeMemText(rawKey, options);
    if (!cleanedKey.ok) return { value: undefined, ok: false };
    const cleanedVal = sanitizeMetadataValue(rawVal, seen, depth + 1, options);
    if (!cleanedVal.ok) return { value: undefined, ok: false };
    out[cleanedKey.text] = cleanedVal.value;
  }
  return { value: out, ok: true };
}

export function sanitizeClaudeMemMetadata(
  metadata: Record<string, unknown>,
  options: { maxSteps?: number } = {}
): { metadata: Record<string, unknown>; ok: boolean } {
  const cleaned = sanitizeMetadataValue(metadata, new WeakSet(), 0, options);
  if (!cleaned.ok || !isRecord(cleaned.value)) {
    return { metadata: {}, ok: false };
  }
  return { metadata: cleaned.value, ok: true };
}

export function filterByClaudeMemProject<T extends ClaudeMemRecord>(items: unknown[], project: string): T[] {
  return items.filter(
    (item): item is T => isRecord(item) && typeof item.project === "string" && item.project === project
  );
}

function buildSafeHeaders(options: {
  includeAuth: boolean;
  token?: string;
  hasJsonBody: boolean;
}): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": CLAUDE_MEM_USER_AGENT,
  };
  if (options.hasJsonBody) {
    headers["Content-Type"] = "application/json";
  }
  if (options.includeAuth && options.token) {
    headers["X-Claude-Mem-Token"] = options.token;
    headers.Authorization = `Bearer ${options.token}`;
  }
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (FORBIDDEN_REQUEST_HEADERS.has(lower) || lower.startsWith("sec-fetch-")) {
      delete headers[key];
    }
  }
  return headers;
}

function normalizeSearchPayload(data: unknown, project: string): ClaudeMemSearchResult {
  if (Array.isArray(data)) {
    const filtered = filterByClaudeMemProject(data, project);
    return {
      observations: filtered,
      sessions: [],
      prompts: [],
      results: filtered,
      totalResults: filtered.length,
    };
  }
  if (!isRecord(data)) {
    return { observations: [], sessions: [], prompts: [], results: [], totalResults: 0 };
  }

  const observations = Array.isArray(data.observations) ? filterByClaudeMemProject(data.observations, project) : [];
  const sessions = Array.isArray(data.sessions) ? filterByClaudeMemProject(data.sessions, project) : [];
  const prompts = Array.isArray(data.prompts) ? filterByClaudeMemProject(data.prompts, project) : [];
  const results = Array.isArray(data.results)
    ? filterByClaudeMemProject(data.results, project)
    : [...observations, ...sessions, ...prompts];

  const countFromBuckets = observations.length + sessions.length + prompts.length;
  const totalResults = countFromBuckets > 0 ? countFromBuckets : results.length;

  return {
    observations,
    sessions,
    prompts,
    results,
    totalResults,
  };
}

function extractObservationIdsFromText(text: string): number[] {
  const withoutPrompts = text.replace(/User\s+Prompt\s*#\d+/gi, "");
  const ids = new Set<number>();
  for (const match of withoutPrompts.matchAll(/#(\d+)\b/g)) {
    const parsed = Number(match[1]);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      ids.add(parsed);
    }
  }
  return [...ids];
}

function extractTimelineText(data: Record<string, unknown>): string | undefined {
  if (typeof data.timeline === "string") return data.timeline;
  if (typeof data.markdown === "string") return data.markdown;
  if (Array.isArray(data.content)) {
    const texts = data.content
      .filter((item): item is { type?: unknown; text?: unknown } => isRecord(item))
      .filter((item) => item.type === "text" && typeof item.text === "string")
      .map((item) => item.text as string);
    if (texts.length > 0) return texts.join("\n");
  }
  return undefined;
}

function directNodeHttpRequestJson(
  endpoint: URL,
  options: {
    method: "GET" | "POST";
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    maxBytes?: number;
    signal?: AbortSignal;
  }
): Promise<ClaudeMemResult<unknown>> {
  const maxBytes = options.maxBytes ?? CLAUDE_MEM_MAX_RESPONSE_BYTES;
  if (options.signal?.aborted) {
    return Promise.resolve({ ok: false, offline: true, error: "Claude-Mem request was aborted" });
  }

  const transport = endpoint.protocol === "https:" ? https : http;

  return new Promise<ClaudeMemResult<unknown>>((resolve) => {
    let settled = false;
    const finish = (result: ClaudeMemResult<unknown>) => {
      if (settled) return;
      settled = true;
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
      resolve(result);
    };

    const req = transport.request(
      endpoint,
      {
        method: options.method,
        headers: options.headers,
        timeout: options.timeoutMs,
        agent: false,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          finish({
            ok: false,
            offline: true,
            status,
            error: "Claude-Mem worker redirects are disallowed",
          });
          return;
        }

        const rawLenHeader = res.headers["content-length"];
        const rawLen = Array.isArray(rawLenHeader) ? rawLenHeader[0] : rawLenHeader;
        let expectedLength: number | null = null;
        if (rawLen !== undefined) {
          const trimmedLen = rawLen.trim();
          if (!/^\d+$/.test(trimmedLen)) {
            res.destroy();
            finish({
              ok: false,
              offline: true,
              status,
              error: "Claude-Mem response had an invalid Content-Length header",
            });
            return;
          }
          expectedLength = Number(trimmedLen);
          if (!Number.isSafeInteger(expectedLength) || expectedLength > maxBytes) {
            res.destroy();
            finish({
              ok: false,
              offline: true,
              status,
              error: "Claude-Mem response exceeded 1 MiB limit",
            });
            return;
          }
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let ended = false;

        res.on("data", (chunk: Buffer) => {
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            res.destroy();
            finish({
              ok: false,
              offline: true,
              status,
              error: "Claude-Mem response exceeded 1 MiB limit",
            });
            return;
          }
          chunks.push(chunk);
        });

        res.on("end", () => {
          ended = true;
          if (expectedLength !== null && totalBytes < expectedLength) {
            finish({
              ok: false,
              offline: true,
              status,
              error: "Claude-Mem response stream was truncated before Content-Length",
            });
            return;
          }

          const rawText = Buffer.concat(chunks, totalBytes).toString("utf8");
          let parsed: unknown = {};
          if (rawText.trim()) {
            try {
              parsed = JSON.parse(rawText);
            } catch {
              finish({
                ok: false,
                offline: true,
                status,
                error: "Claude-Mem returned malformed JSON",
              });
              return;
            }
          }

          if (status < 200 || status >= 300) {
            finish({
              ok: false,
              offline: status >= 500,
              status,
              error: `Claude-Mem worker returned HTTP ${status}`,
            });
            return;
          }

          finish({
            ok: true,
            offline: false,
            status,
            data: parsed,
          });
        });

        res.on("aborted", () => {
          if (!ended) {
            finish({
              ok: false,
              offline: true,
              status,
              error: "Claude-Mem response stream was interrupted",
            });
          }
        });

        res.on("close", () => {
          if (!ended) {
            finish({
              ok: false,
              offline: true,
              status,
              error: "Claude-Mem response stream was truncated",
            });
          }
        });

        res.on("error", () => {
          finish({
            ok: false,
            offline: true,
            status,
            error: "Claude-Mem response stream failed",
          });
        });
      }
    );

    const onAbort = () => {
      req.destroy(new Error("Aborted"));
      finish({ ok: false, offline: true, error: "Claude-Mem request was aborted" });
    };

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    req.on("timeout", () => {
      req.destroy(new Error("Timeout"));
      finish({ ok: false, offline: true, error: "Claude-Mem worker request timed out" });
    });

    req.on("error", () => {
      finish({ ok: false, offline: true, error: "Claude-Mem worker is unreachable" });
    });

    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

export class ClaudeMemClient {
  private readonly enabled: boolean;
  private readonly baseUrl: URL;
  private readonly allowSave: boolean;
  private readonly lockedProject: string | undefined;
  private readonly token: string | undefined;
  private readonly timeoutMs: number;

  constructor(config: ClaudeMemClientConfig = {}) {
    this.enabled = config.enabled === true;
    this.allowSave = config.allowSave === true;
    this.token = validateOptionalToken(config.token);
    this.baseUrl = validateClaudeMemWorkerUrl(config.baseUrl ?? CLAUDE_MEM_DEFAULT_URL, {
      allowRemote: config.allowRemote === true,
      token: this.token,
    });

    const env = config.env ?? process.env;
    const envProjectRaw = env.CLAUDE_MEM_PROJECT;
    const envLocked = envProjectRaw !== undefined ? validateClaudeMemProject(envProjectRaw) : undefined;

    if (config.project !== undefined) {
      this.lockedProject = validateClaudeMemProject(config.project, envLocked);
    } else if (envLocked !== undefined) {
      this.lockedProject = envLocked;
    } else if (config.workspaceDir !== undefined) {
      this.lockedProject = deriveClaudeMemProject(config.workspaceDir);
    } else {
      this.lockedProject = undefined;
    }

    this.timeoutMs =
      typeof config.timeoutMs === "number" && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
        ? config.timeoutMs
        : CLAUDE_MEM_DEFAULT_TIMEOUT_MS;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getLockedProject(): string | undefined {
    return this.lockedProject;
  }

  private resolveProject(project?: string): string {
    const candidate = project ?? this.lockedProject;
    return validateClaudeMemProject(candidate, this.lockedProject);
  }

  private async requestJson(
    pathWithQuery: string,
    options: {
      method: "GET" | "POST";
      includeAuth: boolean;
      body?: Record<string, unknown>;
      signal?: AbortSignal;
    }
  ): Promise<ClaudeMemResult<unknown>> {
    if (!this.enabled) {
      return { ok: false, offline: false, disabled: true, error: "Claude-Mem integration is disabled" };
    }

    const endpoint = new URL(pathWithQuery, this.baseUrl);
    const bodyText = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const headers = buildSafeHeaders({
      includeAuth: options.includeAuth,
      token: this.token,
      hasJsonBody: bodyText !== undefined,
    });
    if (bodyText !== undefined) {
      headers["Content-Length"] = String(Buffer.byteLength(bodyText, "utf8"));
    }

    return directNodeHttpRequestJson(endpoint, {
      method: options.method,
      headers,
      body: bodyText,
      timeoutMs: this.timeoutMs,
      signal: options.signal,
    });
  }

  async health(signal?: AbortSignal): Promise<ClaudeMemResult<Record<string, unknown>>> {
    if (!this.enabled) {
      return { ok: false, offline: false, disabled: true, error: "Claude-Mem integration is disabled" };
    }
    const res = await this.requestJson("/api/health", {
      method: "GET",
      includeAuth: false,
      signal,
    });
    if (!res.ok) return res as ClaudeMemResult<Record<string, unknown>>;
    return {
      ok: true,
      offline: false,
      status: res.status,
      data: isRecord(res.data) ? res.data : { value: res.data },
    };
  }

  async search(
    params: ClaudeMemSearchParams = {},
    signal?: AbortSignal
  ): Promise<ClaudeMemResult<ClaudeMemSearchResult>> {
    if (!this.enabled) {
      return { ok: false, offline: false, disabled: true, error: "Claude-Mem integration is disabled" };
    }
    let project: string;
    try {
      project = this.resolveProject(params.project);
    } catch (error) {
      return {
        ok: false,
        offline: false,
        error: error instanceof Error ? error.message : "Invalid project",
      };
    }

    const queryParams = new URLSearchParams({ format: "json", project });
    if (params.query !== undefined && params.query.trim()) {
      queryParams.set("query", params.query.trim());
    }
    if (params.obsType !== undefined && params.obsType.trim()) {
      queryParams.set("obs_type", params.obsType.trim());
    }
    if (params.resultType !== undefined && params.resultType.trim()) {
      queryParams.set("type", params.resultType.trim());
    }
    if (typeof params.limit === "number" && Number.isFinite(params.limit) && params.limit > 0) {
      queryParams.set("limit", String(Math.trunc(params.limit)));
    }
    if (typeof params.offset === "number" && Number.isFinite(params.offset) && params.offset >= 0) {
      queryParams.set("offset", String(Math.trunc(params.offset)));
    }

    const res = await this.requestJson(`/api/search?${queryParams.toString()}`, {
      method: "GET",
      includeAuth: true,
      signal,
    });
    if (!res.ok) return res as ClaudeMemResult<ClaudeMemSearchResult>;

    return {
      ok: true,
      offline: false,
      status: res.status,
      data: normalizeSearchPayload(res.data, project),
    };
  }

  async semanticSearch(
    params: ClaudeMemSemanticParams,
    signal?: AbortSignal
  ): Promise<ClaudeMemResult<ClaudeMemSemanticResult>> {
    if (!this.enabled) {
      return { ok: false, offline: false, disabled: true, error: "Claude-Mem integration is disabled" };
    }
    let project: string;
    try {
      project = this.resolveProject(params.project);
    } catch (error) {
      return {
        ok: false,
        offline: false,
        error: error instanceof Error ? error.message : "Invalid project",
      };
    }

    const trimmedQuery = typeof params.query === "string" ? params.query.trim() : "";
    if (!trimmedQuery) {
      return {
        ok: true,
        offline: false,
        data: {
          observations: [],
          sessions: [],
          prompts: [],
          results: [],
          totalResults: 0,
          fallback: false,
        },
      };
    }

    if ([...trimmedQuery].length < 3) {
      const fallbackRes = await this.search(
        {
          project,
          query: trimmedQuery,
          limit: params.limit,
        },
        signal
      );
      if (!fallbackRes.ok || !fallbackRes.data) {
        return {
          ok: false,
          offline: fallbackRes.offline,
          status: fallbackRes.status,
          error: fallbackRes.error ?? "Claude-Mem fallback search failed",
        };
      }
      return {
        ok: true,
        offline: false,
        status: fallbackRes.status,
        data: { ...fallbackRes.data, fallback: true },
      };
    }

    const body: Record<string, unknown> = {
      q: trimmedQuery,
      project,
    };
    if (typeof params.limit === "number" && Number.isFinite(params.limit) && params.limit > 0) {
      body.limit = Math.trunc(params.limit);
    }

    const res = await this.requestJson("/api/context/semantic", {
      method: "POST",
      includeAuth: true,
      body,
      signal,
    });
    if (!res.ok) return res as ClaudeMemResult<ClaudeMemSemanticResult>;

    return {
      ok: true,
      offline: false,
      status: res.status,
      data: { ...normalizeSearchPayload(res.data, project), fallback: false },
    };
  }

  async timeline(
    params: ClaudeMemTimelineParams,
    signal?: AbortSignal
  ): Promise<ClaudeMemResult<ClaudeMemTimelineResult>> {
    if (!this.enabled) {
      return { ok: false, offline: false, disabled: true, error: "Claude-Mem integration is disabled" };
    }
    let project: string;
    try {
      project = this.resolveProject(params.project);
    } catch (error) {
      return {
        ok: false,
        offline: false,
        error: error instanceof Error ? error.message : "Invalid project",
      };
    }

    const hasAnchor = params.anchor !== undefined && params.anchor !== null && String(params.anchor).trim() !== "";
    const hasQuery = typeof params.query === "string" && params.query.trim() !== "";
    if (hasAnchor === hasQuery) {
      return {
        ok: false,
        offline: false,
        error: "Claude-Mem timeline requires exactly one of anchor or query",
      };
    }

    const queryParams = new URLSearchParams({ project });
    if (hasAnchor) {
      queryParams.set("anchor", String(params.anchor).trim());
    } else {
      queryParams.set("query", params.query!.trim());
    }
    if (typeof params.depthBefore === "number" && Number.isFinite(params.depthBefore)) {
      queryParams.set("depth_before", String(Math.max(0, Math.trunc(params.depthBefore))));
    }
    if (typeof params.depthAfter === "number" && Number.isFinite(params.depthAfter)) {
      queryParams.set("depth_after", String(Math.max(0, Math.trunc(params.depthAfter))));
    }

    const res = await this.requestJson(`/api/timeline?${queryParams.toString()}`, {
      method: "GET",
      includeAuth: true,
      signal,
    });
    if (!res.ok) return res as ClaudeMemResult<ClaudeMemTimelineResult>;

    if (isRecord(res.data) && res.data.isError === true) {
      return {
        ok: false,
        offline: false,
        status: res.status,
        error: "Claude-Mem timeline returned an error",
      };
    }

    const rawItems = isRecord(res.data)
      ? Array.isArray(res.data.observations)
        ? res.data.observations
        : Array.isArray(res.data.items)
          ? res.data.items
          : []
      : Array.isArray(res.data)
        ? res.data
        : [];

    const excludedCrossProjectIds = new Set<number>();
    for (const item of rawItems) {
      if (isRecord(item) && item.project !== project) {
        const parsedId = Number(item.id);
        if (Number.isSafeInteger(parsedId) && parsedId > 0) {
          excludedCrossProjectIds.add(parsedId);
        }
      }
    }

    const observations = filterByClaudeMemProject(rawItems, project);
    const idSet = new Set<number>();
    for (const obs of observations) {
      const parsedId = Number(obs.id);
      if (Number.isSafeInteger(parsedId) && parsedId > 0) {
        idSet.add(parsedId);
      }
    }

    const rawText = isRecord(res.data) ? extractTimelineText(res.data) : undefined;
    if (rawText) {
      for (const id of extractObservationIdsFromText(rawText)) {
        if (!excludedCrossProjectIds.has(id)) {
          idSet.add(id);
        }
      }
    }

    return {
      ok: true,
      offline: false,
      status: res.status,
      data: {
        observationIds: [...idSet],
        observations,
        ...(rawText ? { rawText } : {}),
      },
    };
  }

  async getObservationsBatch(
    params: ClaudeMemBatchParams,
    signal?: AbortSignal
  ): Promise<ClaudeMemResult<ClaudeMemRecord[]>> {
    if (!this.enabled) {
      return { ok: false, offline: false, disabled: true, error: "Claude-Mem integration is disabled" };
    }
    let project: string;
    try {
      project = this.resolveProject(params.project);
    } catch (error) {
      return {
        ok: false,
        offline: false,
        error: error instanceof Error ? error.message : "Invalid project",
      };
    }

    const ids = Array.isArray(params.ids)
      ? params.ids
          .map((id) => (typeof id === "string" ? id.trim() : id))
          .filter((id) => (typeof id === "number" ? Number.isFinite(id) : id !== ""))
      : [];

    if (ids.length === 0) {
      return { ok: true, offline: false, data: [] };
    }

    const res = await this.requestJson("/api/observations/batch", {
      method: "POST",
      includeAuth: true,
      body: {
        ids,
        project,
        countAccess: false,
      },
      signal,
    });
    if (!res.ok) return res as ClaudeMemResult<ClaudeMemRecord[]>;

    const rawRows = Array.isArray(res.data)
      ? res.data
      : isRecord(res.data) && Array.isArray(res.data.observations)
        ? res.data.observations
        : [];

    return {
      ok: true,
      offline: false,
      status: res.status,
      data: filterByClaudeMemProject(rawRows, project),
    };
  }

  async saveMemory(params: ClaudeMemSaveParams, signal?: AbortSignal): Promise<ClaudeMemResult<ClaudeMemSaveResult>> {
    if (!this.enabled) {
      return { ok: false, offline: false, disabled: true, error: "Claude-Mem integration is disabled" };
    }
    const saveAllowed = params.allowSave !== undefined ? params.allowSave : this.allowSave;
    if (!saveAllowed) {
      return {
        ok: false,
        offline: false,
        disabled: true,
        error: "Claude-Mem memory saving is disabled by default (set allowSave: true to opt in)",
      };
    }

    let project: string;
    try {
      project = this.resolveProject(params.project);
    } catch (error) {
      return {
        ok: false,
        offline: false,
        error: error instanceof Error ? error.message : "Invalid project",
      };
    }

    const cleanedText = sanitizeClaudeMemText(params.text);
    if (!cleanedText.ok || !cleanedText.text.trim()) {
      return {
        ok: false,
        offline: false,
        error: "Claude-Mem memory text is empty after privacy/secret scrubbing",
      };
    }

    let cleanedTitle: string | undefined;
    if (params.title !== undefined) {
      const titleResult = sanitizeClaudeMemText(params.title);
      if (!titleResult.ok) {
        return {
          ok: false,
          offline: false,
          error: "Claude-Mem title failed privacy scrubbing",
        };
      }
      cleanedTitle = titleResult.text.trim() || undefined;
    }

    let cleanedMetadata: Record<string, unknown> | undefined;
    if (params.metadata !== undefined) {
      const metaResult = sanitizeClaudeMemMetadata(params.metadata);
      if (!metaResult.ok) {
        return {
          ok: false,
          offline: false,
          error: "Claude-Mem metadata failed privacy scrubbing",
        };
      }
      cleanedMetadata = metaResult.metadata;
    }

    const body: Record<string, unknown> = {
      text: cleanedText.text.trim(),
      project,
    };
    if (cleanedTitle) body.title = cleanedTitle;
    if (cleanedMetadata) body.metadata = cleanedMetadata;

    const res = await this.requestJson("/api/memory/save", {
      method: "POST",
      includeAuth: true,
      body,
      signal,
    });
    if (!res.ok) return res as ClaudeMemResult<ClaudeMemSaveResult>;

    if (isRecord(res.data) && (res.data.success === false || res.data.saved === false || res.data.ok === false)) {
      return {
        ok: false,
        offline: false,
        status: res.status,
        error: "Claude-Mem worker refused save request",
        data: { saved: false },
      };
    }

    const id =
      isRecord(res.data) && (typeof res.data.id === "string" || typeof res.data.id === "number")
        ? res.data.id
        : undefined;

    return {
      ok: true,
      offline: false,
      status: res.status,
      data: { saved: true, ...(id !== undefined ? { id } : {}) },
    };
  }
}

export function createClaudeMemClient(config: ClaudeMemClientConfig = {}): ClaudeMemClient {
  return new ClaudeMemClient(config);
}
