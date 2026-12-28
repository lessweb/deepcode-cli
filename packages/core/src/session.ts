import { AsyncLocalStorage } from "node:async_hooks";
import { Worktrees, containsDirectory, type WorktreeEntry } from "./worktrees";
import {
  agentSubtree,
  normalizeSubagent,
  reconcileAgentWaits,
  type SubagentInfo,
  type SubagentLink,
  type SubagentTask,
} from "./subagent";
import { SessionRuntime, type PromptContent, type QueuedMessage, type QueuePausedReason } from "./prompt-queue";
import { appendHistoryEntry, type ResolvedHistorySettings } from "./common/message-history";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as crypto from "crypto";
import { stripVTControlCharacters } from "node:util";
import { fileURLToPath, pathToFileURL } from "url";
import lockfile from "proper-lockfile";
import matter from "gray-matter";
import ejs from "ejs";
import type {
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import { launchNotifyScript } from "./common/notify";
import { buildThinkingRequestOptions } from "./common/openai-thinking";
import { summarizeReasoning } from "./common/reasoning-summary";
import { firstMessageTitlePrompt, recentConversationTitlePrompt, generateSessionTitle } from "./common/session-title";
import { assertSessionIdAvailable, isValidSessionId } from "./common/session-id";
import { readTextFileWithMetadata } from "./common/file-utils";
import {
  buildSkillCatalogPrompt,
  buildSkillDocumentsPrompt,
  getCompactPrompt,
  frameCompactSummary,
  getExtensionRoot,
  getPlanModePrompt,
  getRuntimeContext,
  getSystemPrompt,
  getTools,
} from "./prompt";
import {
  ToolExecutor,
  type CreateOpenAIClient,
  type ProcessTimeoutControl,
  type ProcessTimeoutInfo,
  type PluginRateLimitedTool,
  type SharpLoader,
  type ToolExecutionHooks,
  type ToolExecutionFollowUpMessage,
  type ToolExecutionResult,
  type ToolCallExecution,
} from "./tools/executor";
import { McpManager } from "./mcp/mcp-manager";
import {
  DEFAULT_SUBAGENT_SETTINGS,
  type SubagentSettings,
  DEFAULT_FILE_EXPIRES_AFTER_SECONDS,
  DEFAULT_FILE_QUOTA_CLEANUP_BATCH,
  DEFAULT_FILE_REFRESH_MARGIN_SECONDS,
  DEFAULT_FILES_API_TIMEOUT_MS,
  DEFAULT_MAX_REQUEST_FILES_BYTES,
  DEFAULT_MAX_SESSION_ENTRIES,
  PERMISSION_SCOPES,
  getDefaultAutoCompactWindow,
  getDefaultContextWindow,
  type McpServerConfig,
  type ResolvedExperimentalSettings,
  type PermissionScope,
  type PermissionSettings,
} from "./settings";
import { logApiError } from "./common/error-logger";
import { logOpenAIChatCompletionDebug, normalizeDebugError } from "./common/debug-logger";
import { describeLlmError, getLlmErrorDetails } from "./common/llm-error";
import { killProcessTree } from "./common/process-tree";
import { GitFileHistory, type FileHistoryCheckpointResult } from "./common/file-history";
import { clearSessionState, getSnippet, rebuildSessionStateFromHistory } from "./common/state";
import {
  appendProjectPermissionAllows,
  buildPermissionToolExecution,
  computeToolCallPermissions,
  hasUserPermissionReplies,
  normalizeAskPermissions,
  parseToolCallForPermissions,
  type AskPermissionRequest,
  type MessageToolPermission,
  type PermissionReply,
  type PermissionPlan,
  type PermissionToolCall,
  type UserToolPermission,
} from "./common/permissions";
import { clearSessionWorkingDir } from "./tools/bash-handler";
import { reportNewPrompt } from "./common/telemetry";
import { OpenAIMessageConverter } from "./common/openai-message-converter";
import { supportsMultimodal, type MultimodalMode } from "./common/model-capabilities";
import {
  decodeDeepSeekImageDataUrl,
  DeepSeekFileStore,
  type DeepSeekFileReference,
  type DeepSeekFilesPolicy,
} from "./common/deepseek-files";
import {
  compactBudget,
  compactPrefixes,
  estimateRequestBytes,
  estimateRequestTokens,
  imageOffloadCount,
  isContextOverflow,
  isFixedContext,
} from "./common/compaction";
import { loadImageFile } from "./tools/image-file";
import {
  getLlmRetryDelayMs,
  getLlmRetryAfterMs,
  isRetryableLlmError,
  LlmStreamDisconnectedError,
  MAX_LLM_RETRIES,
  waitForLlmRetry,
} from "./common/llm-retry";
import { LlmStreamAttempt } from "./common/llm-stream";
import { generateToolCallId, getCurrentToolCallBatch } from "./common/tool-call-batch";
import {
  assertCurrentPermissionReplies,
  getSessionWaitReason,
  reconcileSessionWaitState,
  type SessionWaitState,
} from "./session-wait-state";
import {
  editSessionMessageHistory,
  deleteSessionMessageHistory,
  refreshEditedToolPermissions,
  type SessionMessageTarget,
  type SessionMessageTab,
} from "./session-message-edit";

export type { PermissionScope } from "./settings";
export type {
  AskPermissionRequest,
  AskPermissionScope,
  BashPermissionScope,
  MessageToolPermission,
  PermissionDecision,
  UserToolPermission,
} from "./common/permissions";

const MAX_PROJECT_CODE_LENGTH = 64;
const PROJECT_CODE_HASH_LENGTH = 16;
const BACKGROUND_FAILURE_LOG_TAIL_CHARS = 4000;
const PLAN_MODE_ON_STATUS_MESSAGE = "  └ Set Plan Mode on. Awaiting <proposed_plan>.";
const PLAN_MODE_OFF_STATUS_MESSAGE = "  └ Set Plan Mode off.";
const PLAN_MODE_FORCE_ASK_SCOPES = [
  "write-in-cwd",
  "write-out-cwd",
  "delete-in-cwd",
  "delete-out-cwd",
  "mutate-git-log",
] as const satisfies readonly PermissionScope[];

type ChatCompletionDebugOptions = {
  enabled?: boolean;
  location: string;
  baseURL?: string;
  params?: Record<string, unknown>;
};

export function getCompactPromptTokenThreshold(model: string): number {
  return getDefaultAutoCompactWindow(model);
}

// Keep project storage paths short enough for Git's internal files on Windows.
export function getProjectCode(projectRoot: string): string {
  const legacyCode = getLegacyProjectCode(projectRoot);
  if (legacyCode.length <= MAX_PROJECT_CODE_LENGTH) {
    return legacyCode;
  }

  const normalizedRoot = path.resolve(projectRoot);
  const hashInput = process.platform === "win32" ? normalizedRoot.toLowerCase() : normalizedRoot;
  const hash = crypto.createHash("sha256").update(hashInput).digest("hex").slice(0, PROJECT_CODE_HASH_LENGTH);
  const prefixLimit = MAX_PROJECT_CODE_LENGTH - PROJECT_CODE_HASH_LENGTH - 1;
  const basename = path.basename(normalizedRoot);
  const prefix =
    sanitizeProjectCodePart(basename)
      .slice(0, prefixLimit)
      .replace(/[-.]+$/g, "") || "project";
  return `${prefix}-${hash}`;
}

function getLegacyProjectCode(projectRoot: string): string {
  return projectRoot.replace(/[\\/]/g, "-").replace(/:/g, "");
}

function isWindowsIndexContention(code: string | undefined): boolean {
  return process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY");
}

function sanitizeProjectCodePart(value: string): string {
  return value
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
}

function replaceStringValues(value: unknown, search: string, replacement: string): unknown {
  if (typeof value === "string") {
    return value.split(search).join(replacement);
  }
  if (Array.isArray(value)) {
    return value.map((item) => replaceStringValues(item, search, replacement));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, replaceStringValues(item, search, replacement)])
    );
  }
  return value;
}

function isUsageRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function summarizeCompletionOptions(options?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!options) {
    return undefined;
  }
  return {
    ...options,
    signal: options.signal instanceof AbortSignal ? { aborted: options.signal.aborted } : options.signal,
  };
}

function addUsageValue(current: unknown, next: unknown): unknown {
  if (typeof next === "number") {
    return (typeof current === "number" ? current : 0) + next;
  }

  if (isUsageRecord(next)) {
    const currentRecord = isUsageRecord(current) ? current : {};
    const result: Record<string, unknown> = { ...currentRecord };
    for (const [key, value] of Object.entries(next)) {
      result[key] = addUsageValue(currentRecord[key], value);
    }
    return result;
  }

  return next;
}

function accumulateUsage(current: ModelUsage | null, next: unknown | null | undefined): ModelUsage | null {
  if (next == null) {
    return current ?? null;
  }
  return addUsageValue(current, next) as ModelUsage;
}

function usageWithRequestCount(usage: ModelUsage): ModelUsage {
  const totalReqs = typeof usage.total_reqs === "number" ? usage.total_reqs + 1 : 1;
  return {
    ...usage,
    total_reqs: totalReqs,
  };
}

function accumulateUsagePerModel(
  current: Record<string, ModelUsage> | null | undefined,
  model: string,
  next: ModelUsage | null | undefined
): Record<string, ModelUsage> | null {
  if (next == null) {
    return current ?? null;
  }

  const usagePerModel = { ...(current ?? {}) };
  const modelName = model.trim() || "unknown";
  usagePerModel[modelName] = accumulateUsage(usagePerModel[modelName] ?? null, usageWithRequestCount(next))!;
  return usagePerModel;
}

function getTotalTokens(usage: ModelUsage | null | undefined): number {
  if (!isUsageRecord(usage)) {
    return 0;
  }
  const totalTokens = usage.total_tokens;
  return typeof totalTokens === "number" ? totalTokens : 0;
}

function getCompletionTokens(usage: ModelUsage | null | undefined): number {
  return typeof usage?.completion_tokens === "number" && Number.isFinite(usage.completion_tokens)
    ? Math.max(0, usage.completion_tokens)
    : 0;
}

function emptySessionStats(): SessionStats {
  return {
    turns: 0,
    steps: 0,
    llmTimeMs: 0,
    decodeTimeMs: 0,
    ttftMs: 0,
    ttftCount: 0,
    toolTimeMs: 0,
    outputTokens: 0,
  };
}

type CompletionTiming = {
  llmTimeMs: number;
  ttftMs: number | null;
  decodeTimeMs: number;
};

type CompletionResponse = {
  choices?: Array<{ message?: Record<string, unknown>; finish_reason?: string | null }>;
  usage?: ModelUsage | null;
  timing?: CompletionTiming;
};

export function addCompletionStats(
  current: SessionStats | undefined,
  timing: CompletionTiming | undefined,
  usage: ModelUsage | null | undefined,
  toolTimeMs = 0
): SessionStats {
  const stats = current ?? emptySessionStats();
  if (!timing) {
    return toolTimeMs > 0 ? { ...stats, toolTimeMs: stats.toolTimeMs + toolTimeMs } : stats;
  }
  const completionTokens = getCompletionTokens(usage);
  const hasDecodeUsage = completionTokens > 0 && timing.decodeTimeMs > 0;
  return {
    ...stats,
    steps: stats.steps + 1,
    llmTimeMs: stats.llmTimeMs + timing.llmTimeMs,
    ttftMs: stats.ttftMs + (timing.ttftMs ?? 0),
    ttftCount: stats.ttftCount + (timing.ttftMs === null ? 0 : 1),
    decodeTimeMs: stats.decodeTimeMs + (hasDecodeUsage ? timing.decodeTimeMs : 0),
    outputTokens: stats.outputTokens + (hasDecodeUsage ? completionTokens : 0),
    toolTimeMs: stats.toolTimeMs + toolTimeMs,
  };
}

export type SessionStatus =
  | "failed"
  | "pending"
  | "processing"
  | "waiting_for_agent"
  | "waiting_for_user"
  | "completed"
  | "interrupted"
  | "ask_permission"
  | "permission_denied";

export type ModelUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  completion_tokens_details?: Record<string, unknown>;
  prompt_tokens_details?: Record<string, unknown>;
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
  total_reqs?: number;
};

export type SessionStats = {
  turns: number;
  steps: number;
  llmTimeMs: number;
  decodeTimeMs: number;
  ttftMs: number;
  ttftCount: number;
  toolTimeMs: number;
  outputTokens: number;
};

export type SessionProcessEntry = {
  toolCallId?: string;
  runInBackground?: boolean;
  startTime: string;
  command: string;
  timeoutMs?: number;
  deadlineAt?: string;
  timedOut?: boolean;
};

export type BashTimeoutAdjustment = {
  processId: string;
  timeoutMs: number;
  deadlineAt: string;
  timedOut: boolean;
};

export type SessionEntry = {
  subagent?: SubagentInfo;
  worktreePath?: string;
  workingDirectory?: string;
  id: string;
  summary: string | null;
  assistantReply: string | null;
  assistantThinking: string | null;
  assistantRefusal: string | null;
  toolCalls: unknown[] | null;
  status: SessionStatus;
  failReason: string | null;
  usage: ModelUsage | null;
  usagePerModel: Record<string, ModelUsage> | null;
  stats?: SessionStats;
  activeTokens: number;
  createTime: string;
  updateTime: string;
  processes: Map<string, SessionProcessEntry> | null; // {pid: process info}
  askPermissions?: AskPermissionRequest[];
  planMode?: boolean;
  pluginRateLimitedTool?: PluginRateLimitedTool;
  autoTitlePending?: boolean;
  usingPlus?: boolean;
  forkedFrom?: {
    sessionId: string;
    messageId: string;
  };
};

export type SessionsIndex = {
  version: 1;
  entries: SessionEntry[];
  originalPath: string;
};

export type SessionMessageRole = "system" | "user" | "assistant" | "tool";

export type SessionHistoryCursor = {
  before: number;
  device: number;
  inode: number;
  size: number;
};

const SESSION_HISTORY_PAGE_BYTES = 5 * 1024 * 1024;

export type MessageMeta = {
  subagent?: SubagentLink;
  subagentResult?: SubagentLink;
  function?: unknown;
  paramsMd?: string;
  resultMd?: string;
  asThinking?: boolean;
  isAnswers?: boolean;
  isSummary?: boolean;
  isToolFollowUp?: boolean;
  omittedImages?: string[];
  isModelChange?: boolean;
  skill?: SkillInfo;
  skillCatalog?: Array<{ name: string; description: string }>;
  permissions?: MessageToolPermission[];
  userPrompt?: UserPromptContent;
  /** Display-only reasoning summary; never sent back as assistant content. */
  reasoningSummary?: string;
};

export type SessionMessage = {
  id: string;
  sessionId: string;
  role: SessionMessageRole;
  content: string | null;
  contentParams: unknown | null;
  messageParams: unknown | null;
  compacted: boolean;
  visible: boolean;
  createTime: string;
  updateTime: string;
  meta?: MessageMeta;
  html?: string;
  checkpointHash?: string;
};

export type UndoTarget = {
  message: SessionMessage;
  index: number;
  canRestoreCode: boolean;
};

export type UserPromptContent = PermissionReply & {
  text?: string;
  imageUrls?: string[];
  skills?: SkillInfo[];
  planMode?: boolean;
  isAnswers?: boolean;
};

type PersistedPromptImage = {
  buffer: Buffer;
  extension: ".gif" | ".jpg" | ".png" | ".webp";
};

export type SkillInfo = {
  name: string;
  path: string;
  description: string;
  isLoaded?: boolean;
  allowImplicitInvocation?: boolean;
};

export type SessionManagerOptions = {
  projectRoot: string;
  createOpenAIClient: CreateOpenAIClient;
  createOpenAIClientForRoot?: (root: string) => CreateOpenAIClient;
  getResolvedSettingsForRoot?: (root: string) => ReturnType<SessionManagerOptions["getResolvedSettings"]>;
  getResolvedSettings: () => {
    model: string;
    maxSessionEntries?: number;
    multimodal?: MultimodalMode;
    filesApiEnabled?: boolean;
    filesApiTimeoutMs?: number;
    fileExpiresAfterSeconds?: number;
    fileRefreshMarginSeconds?: number;
    fileQuotaCleanupBatch?: number;
    maxRequestFilesBytes?: number;
    contextWindow?: number;
    autoCompactWindow?: number;
    retainRatio?: number;
    retainTokens?: number;
    webSearchTool?: string;
    mcpServers?: Record<string, McpServerConfig>;
    permissions?: Required<PermissionSettings>;
    enabledSkills?: Record<string, boolean>;
    history?: ResolvedHistorySettings;
    experimental?: ResolvedExperimentalSettings;
    subagent?: Partial<SubagentSettings>;
  };
  renderMarkdown: (text: string) => string;
  onAssistantMessage: (message: SessionMessage, shouldConnect: boolean) => void;
  onUserMessage?: (message: SessionMessage) => void;
  onSessionEntryUpdated?: (entry: SessionEntry) => void;
  onToolStart?: (toolCallId: string, sessionId: string) => void;
  onAssistantDelta?: (part: "content" | "reasoning", text: string, sessionId: string) => void;
  onLlmStreamProgress?: (progress: LlmStreamProgress) => void;
  onLlmRetry?: (event: LlmRetryEvent) => void;
  onMcpStatusChanged?: () => void;
  onProcessStdout?: (pid: number, chunk: string, sessionId: string) => void;
  loadSharp?: SharpLoader;
  writeFile?: (
    request: Parameters<NonNullable<ToolExecutionHooks["writeFile"]>>[0],
    sessionId: string
  ) => Promise<void | "local">;
  nonInteractive?: boolean;
};

export type LlmStreamProgress = {
  requestId: string;
  sessionId?: string;
  startedAt: string;
  estimatedTokens: number;
  formattedTokens: string;
  previewText?: string;
  streamingContent?: string;
  phase: "start" | "update" | "end";
};

export type LlmRetryEvent = {
  requestId: string;
  sessionId?: string;
  error: string;
  attempt: number;
  maxRetries: number;
  delayMs: number;
};

type DirectoryServices = {
  client: CreateOpenAIClient;
  executor: ToolExecutor;
  mcp: McpManager;
  initializing?: Promise<void>;
};

export class SessionManager {
  private readonly worktrees: Worktrees;
  private workingDirectory: string;
  // Concurrent turns must retain their original directory when the picker changes focus.
  private readonly executionRoot = new AsyncLocalStorage<string>();
  private readonly delegatedClient = new AsyncLocalStorage<ReturnType<CreateOpenAIClient> | undefined>();
  private readonly services = new Map<string, DirectoryServices>();
  private readonly bindings = new Map<string, string>();
  private readonly removing = new Set<string>();
  private readonly clientForRoot: (root: string) => CreateOpenAIClient;
  private readonly createOpenAIClient: CreateOpenAIClient;
  private readonly getResolvedSettings: SessionManagerOptions["getResolvedSettings"];
  private mcpStarted = false;

  private get projectRoot() {
    return this.executionRoot.getStore() ?? this.workingDirectory;
  }

  private directoryServices(root = this.projectRoot): DirectoryServices {
    let services = this.services.get(root);
    if (!services) {
      const client = this.clientForRoot(root);
      const mcp = new McpManager(root);
      mcp.setOnStatusChanged(() => this.onMcpStatusChanged?.());
      services = { client, mcp, executor: new ToolExecutor(root, client, mcp, this.loadSharp) };
      this.services.set(root, services);
    }
    return services;
  }

  private get toolExecutor() {
    return this.directoryServices().executor;
  }
  private get mcpManager() {
    return this.directoryServices().mcp;
  }
  private get mcpToolDefinitions() {
    return this.mcpManager.getMcpToolDefinitions();
  }

  private readonly onAssistantMessage: (message: SessionMessage, shouldConnect: boolean) => void;
  private readonly onUserMessage?: (message: SessionMessage) => void;
  private readonly onSessionEntryUpdated?: (entry: SessionEntry) => void;
  private readonly onToolStart?: SessionManagerOptions["onToolStart"];
  private readonly onAssistantDelta?: SessionManagerOptions["onAssistantDelta"];
  private readonly onLlmStreamProgress?: (progress: LlmStreamProgress) => void;
  private readonly onLlmRetry?: (event: LlmRetryEvent) => void;
  private readonly onMcpStatusChanged?: () => void;
  private readonly onProcessStdout?: (pid: number, chunk: string, sessionId: string) => void;
  private readonly nonInteractive: boolean;
  private activeSessionId: string | null = null;
  private readonly runtimes = new Map<string, SessionRuntime>();
  private readonly runtimeListeners = new Set<() => void>();
  private disposed = false;
  private readonly sessionPermissionAllows = new Map<string, Set<PermissionScope>>();
  private readonly processTimeoutControls = new Map<string, ProcessTimeoutControl>();
  private readonly liveProcessKeys = new Set<string>();
  private readonly loadSharp?: SharpLoader;
  private readonly writeFile?: SessionManagerOptions["writeFile"];
  private readonly messageConverter: OpenAIMessageConverter;
  private readonly deepSeekFiles = new DeepSeekFileStore();

  constructor(options: SessionManagerOptions) {
    this.worktrees = new Worktrees(options.projectRoot);
    this.workingDirectory = this.worktrees.initialDirectory;
    this.onAssistantDelta = options.onAssistantDelta;
    this.onToolStart = options.onToolStart;
    this.clientForRoot = (root) =>
      root === options.projectRoot
        ? options.createOpenAIClient
        : (options.createOpenAIClientForRoot?.(root) ?? options.createOpenAIClient);
    this.createOpenAIClient = () => this.delegatedClient.getStore() ?? this.directoryServices().client();
    this.createOpenAIClient.prepare = async (signal) => {
      await this.directoryServices().client.prepare?.(signal);
    };

    this.getResolvedSettings = () =>
      options.getResolvedSettingsForRoot?.(this.projectRoot) ?? options.getResolvedSettings();
    this.onAssistantMessage = options.onAssistantMessage;
    this.onUserMessage = options.onUserMessage;
    this.onSessionEntryUpdated = options.onSessionEntryUpdated;
    this.onLlmStreamProgress = options.onLlmStreamProgress;
    this.onLlmRetry = options.onLlmRetry;
    this.onProcessStdout = options.onProcessStdout;
    this.nonInteractive = options.nonInteractive === true;
    this.loadSharp = options.loadSharp;
    this.writeFile = options.writeFile;
    this.mcpManager.prepare(this.getResolvedSettings().mcpServers);
    // prepare() emits synchronously, before callers can access the new SessionManager.
    this.onMcpStatusChanged = options.onMcpStatusChanged;
    this.messageConverter = new OpenAIMessageConverter({
      renderInitPrompt: () => this.renderInitCommandPrompt(),
    });
  }

  /**
   * @deprecated Use messageConverter.buildMessages directly.
   * Kept for test compatibility.
   */
  buildOpenAIMessages(
    messages: SessionMessage[],
    thinkingEnabled: boolean,
    model: string,
    multimodal?: MultimodalMode
  ): ChatCompletionMessageParam[] {
    return this.messageConverter.buildMessages(messages, thinkingEnabled, model, multimodal);
  }

  async initMcpServers(servers?: Record<string, McpServerConfig>): Promise<void> {
    this.mcpStarted = true;
    this.assertAvailable(this.workingDirectory);
    const services = this.directoryServices(this.workingDirectory);
    await (services.initializing ??= services.mcp.initialize(servers));
  }

  private initializeDirectory(root: string) {
    if (!this.mcpStarted || this.disposed || !fs.existsSync(root)) return;
    const services = this.directoryServices(root);
    return (services.initializing ??= this.executionRoot.run(root, () =>
      services.mcp.initialize(this.getResolvedSettings().mcpServers)
    ));
  }

  getMcpStatus() {
    return this.directoryServices(this.workingDirectory).mcp.getStatus();
  }

  async reconnectMcpServer(name: string, config?: McpServerConfig): Promise<void> {
    await this.directoryServices(this.workingDirectory).mcp.reconnect(name, config);
  }

  dispose(): void {
    this.disposed = true;
    for (const runtime of this.runtimes.values()) runtime.dispose();
    this.runtimes.clear();
    this.runtimeListeners.clear();
    for (const controller of this.titleControllers.values()) controller.abort();
    this.titleControllers.clear();
    this.killLiveProcesses();
    this.sessionPermissionAllows.clear();
    this.processTimeoutControls.clear();
    for (const services of this.services.values()) services.mcp.disconnect();
    this.services.clear();
    this.requestUsageAnchors.clear();
  }

  private readonly compactingSessions = new Set<string>();
  private readonly titleControllers = new Map<string, AbortController>();
  private readonly requestUsageAnchors = new Map<
    string,
    {
      route: string;
      hashes: string[];
      estimate: number;
      tokens: number;
    }
  >();

  private estimateStreamTokens(text: string): number {
    let tokens = 0;
    for (const char of text) {
      tokens += /[\u3400-\u9fff\uf900-\ufaff]/u.test(char) ? 0.6 : 0.3;
    }
    return tokens;
  }

  private formatEstimatedTokens(tokens: number): string {
    if (tokens <= 0) {
      return "0";
    }

    const roundedTokens = Math.round(tokens);
    if (roundedTokens <= 0) {
      return "0";
    }

    if (roundedTokens < 100) {
      return String(roundedTokens);
    }

    if (roundedTokens < 10000) {
      return `${Number((roundedTokens / 1000).toFixed(1))}k`;
    }

    return `${Math.round(roundedTokens / 1000)}k`;
  }

  private formatStreamPreview(text?: string): string | undefined {
    if (text === undefined) {
      return undefined;
    }

    return stripVTControlCharacters(text)
      .replace(/\r\n|[\r\n\t\u2028\u2029]/g, " ")
      .replace(/[\x00-\x1f\x7f-\x9f]/g, "");
  }

  private emitLlmStreamProgress(
    requestId: string,
    startedAt: string,
    estimatedTokens: number,
    phase: LlmStreamProgress["phase"],
    sessionId?: string,
    previewText?: string,
    streamingContent?: string
  ): void {
    this.onLlmStreamProgress?.({
      requestId,
      sessionId,
      startedAt,
      estimatedTokens: Math.round(estimatedTokens),
      formattedTokens: this.formatEstimatedTokens(estimatedTokens),
      previewText: this.formatStreamPreview(previewText),
      streamingContent,
      phase,
    });
  }

  private isAbortLikeError(error: unknown): boolean {
    if (!(error instanceof Error)) {
      return false;
    }

    return error.name === "AbortError" || error.constructor.name === "APIUserAbortError";
  }

  private throwIfAborted(signal?: AbortSignal | null): void {
    if (!signal?.aborted) {
      return;
    }

    const error = new Error("Request was aborted.");
    error.name = "AbortError";
    throw error;
  }

  private getDeepSeekFilesSettings(): {
    enabled: boolean;
    maxRequestFilesBytes: number;
    policy: DeepSeekFilesPolicy;
  } {
    const settings = this.getResolvedSettings();
    return {
      enabled: settings.filesApiEnabled === true,
      maxRequestFilesBytes: settings.maxRequestFilesBytes ?? DEFAULT_MAX_REQUEST_FILES_BYTES,
      policy: {
        timeoutMs: settings.filesApiTimeoutMs ?? DEFAULT_FILES_API_TIMEOUT_MS,
        expiresAfterSeconds: settings.fileExpiresAfterSeconds ?? DEFAULT_FILE_EXPIRES_AFTER_SECONDS,
        refreshMarginSeconds: settings.fileRefreshMarginSeconds ?? DEFAULT_FILE_REFRESH_MARGIN_SECONDS,
        quotaCleanupBatch: settings.fileQuotaCleanupBatch ?? DEFAULT_FILE_QUOTA_CLEANUP_BATCH,
      },
    };
  }

  private async buildMessagesWithDeepSeekFiles(
    messages: SessionMessage[],
    thinkingEnabled: boolean,
    model: string,
    apiKey: string,
    signal: AbortSignal
  ): Promise<{ messages: ChatCompletionMessageParam[]; references: DeepSeekFileReference[] }> {
    const settings = this.getDeepSeekFilesSettings();
    const converted = this.messageConverter.buildMessages(messages, thinkingEnabled, model, "on");
    const images: Array<{
      messageIndex: number;
      contentIndex: number;
      image: ReturnType<typeof decodeDeepSeekImageDataUrl>;
    }> = [];
    let totalBytes = 0;
    const uniqueImages = new Map<string, ReturnType<typeof decodeDeepSeekImageDataUrl>>();

    for (let messageIndex = 0; messageIndex < converted.length; messageIndex += 1) {
      const content = (converted[messageIndex] as { content?: unknown }).content;
      if (!Array.isArray(content)) {
        continue;
      }
      for (let contentIndex = 0; contentIndex < content.length; contentIndex += 1) {
        const part = content[contentIndex] as { type?: unknown; image_url?: { url?: unknown } };
        if (part.type !== "image_url" || typeof part.image_url?.url !== "string") {
          continue;
        }
        const image = decodeDeepSeekImageDataUrl(part.image_url.url, images.length);
        if (!uniqueImages.has(image.hash)) {
          totalBytes += image.buffer.byteLength;
          if (totalBytes > settings.maxRequestFilesBytes) {
            throw new Error(
              `Images in this request exceed the configured ${settings.maxRequestFilesBytes}-byte Files API limit.`
            );
          }
          uniqueImages.set(image.hash, image);
        }
        images.push({ messageIndex, contentIndex, image });
      }
    }

    const uniqueImageList = [...uniqueImages.values()];
    const references = await Promise.all(
      uniqueImageList.map((image) => this.deepSeekFiles.ensureUploaded(image, apiKey, settings.policy, signal))
    );
    const referencesByHash = new Map(uniqueImageList.map((image, index) => [image.hash, references[index]] as const));
    const result = converted.map((message) => {
      const content = (message as { content?: unknown }).content;
      return Array.isArray(content) ? ({ ...message, content: [...content] } as ChatCompletionMessageParam) : message;
    });
    for (let index = 0; index < images.length; index += 1) {
      const image = images[index];
      const content = (result[image.messageIndex] as { content: unknown[] }).content;
      content[image.contentIndex] = { type: "file", file_id: referencesByHash.get(image.image.hash)!.fileId };
    }
    return { messages: result, references };
  }

  private isRejectedDeepSeekFile(error: unknown): boolean {
    const status = (error as { status?: unknown } | null)?.status;
    if (status !== 400) {
      return false;
    }
    const detail = error instanceof Error ? error.message : String(error);
    const file = /\bfile(?:[_ -]?(?:id|api|not[_ -]?found|deleted|expired))?/i.test(detail);
    const missing =
      /(?:expired|not[_ -]?found|deleted|do(?:es)? not exist|not created under (?:this|your) account)/i.test(detail);
    const invalidId = /(?:invalid.{0,20}file[_ -]?(?:id|api)|file[_ -]?(?:id|api).{0,20}invalid)/i.test(detail);
    return file && (missing || invalidId);
  }

  private async createChatCompletionStream(
    client: NonNullable<ReturnType<CreateOpenAIClient>["client"]>,
    request: Record<string, unknown>,
    options?: Record<string, unknown>,
    sessionId?: string,
    debug?: ChatCompletionDebugOptions,
    streamAssistant = false
  ): Promise<CompletionResponse> {
    const requestId = crypto.randomUUID();
    const signal = options?.signal as AbortSignal | undefined;
    for (let retryCount = 0; ; retryCount += 1) {
      try {
        return await this.createChatCompletionStreamAttempt(
          client,
          request,
          options,
          sessionId,
          debug,
          requestId,
          streamAssistant
        );
      } catch (error) {
        if (signal?.aborted || retryCount >= MAX_LLM_RETRIES || !isRetryableLlmError(error)) {
          throw error;
        }
        const attempt = retryCount + 1;
        const delayMs = getLlmRetryAfterMs(error) ?? getLlmRetryDelayMs(attempt);
        const errorMessage = describeLlmError(error);
        if (sessionId) {
          this.onAssistantMessage(
            this.buildAssistantMessage(sessionId, `Request failed: ${errorMessage}`, null),
            false
          );
        }
        this.onLlmRetry?.({
          requestId,
          sessionId,
          error: errorMessage,
          attempt,
          maxRetries: MAX_LLM_RETRIES,
          delayMs,
        });
        await waitForLlmRetry(delayMs, signal);
      }
    }
  }

  private async createChatCompletionStreamAttempt(
    client: NonNullable<ReturnType<CreateOpenAIClient>["client"]>,
    request: Record<string, unknown>,
    options: Record<string, unknown> | undefined,
    sessionId: string | undefined,
    debug: ChatCompletionDebugOptions | undefined,
    requestId: string,
    streamAssistant: boolean
  ): Promise<CompletionResponse> {
    const startedAt = new Date().toISOString();
    const startedAtMs = Date.now();
    let estimatedTokens = 0;
    let firstTokenAtMs: number | undefined;
    let completedAtMs = startedAtMs;
    const outerSignal = options?.signal as AbortSignal | undefined;
    this.throwIfAborted(outerSignal);
    const attempt = new LlmStreamAttempt(outerSignal);
    this.emitLlmStreamProgress(requestId, startedAt, estimatedTokens, "start", sessionId);
    const attemptOptions = { ...options, signal: attempt.signal, maxRetries: 0 };

    const streamRequest = {
      ...request,
      stream: true,
      stream_options: {
        ...(isUsageRecord(request.stream_options) ? request.stream_options : {}),
        include_usage: true,
      },
    };

    let response: unknown;
    try {
      const pending = client.chat.completions.create(
        streamRequest as ChatCompletionCreateParamsStreaming,
        attemptOptions
      );
      // Custom clients can return an already parsed stream without SDK helpers.
      response =
        typeof pending?.asResponse === "function"
          ? attempt.parseResponse(await attempt.waitFor(pending.asResponse()), client)
          : await attempt.waitFor(pending);
    } catch (requestError) {
      this.logChatCompletionDebug(debug, {
        timestamp: new Date().toISOString(),
        location: debug?.location ?? "SessionManager.createChatCompletionStream:create",
        requestId,
        sessionId,
        model: typeof request.model === "string" ? request.model : undefined,
        baseURL: debug?.baseURL,
        durationMs: Date.now() - startedAtMs,
        params: { ...debug?.params, options: summarizeCompletionOptions(attemptOptions) },
        request: streamRequest,
        error: normalizeDebugError(requestError),
      });
      logApiError({
        timestamp: new Date().toISOString(),
        location: "SessionManager.createChatCompletionStream:create",
        requestId,
        sessionId,
        model: typeof request.model === "string" ? request.model : undefined,
        error: getLlmErrorDetails(requestError),
        request: streamRequest,
      });
      attempt.dispose(true);
      this.emitLlmStreamProgress(requestId, startedAt, estimatedTokens, "end", sessionId);
      throw requestError;
    }

    if (!response || typeof (response as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] !== "function") {
      attempt.dispose();
      this.emitLlmStreamProgress(requestId, startedAt, estimatedTokens, "end", sessionId);
      this.logChatCompletionDebug(debug, {
        timestamp: new Date().toISOString(),
        location: debug?.location ?? "SessionManager.createChatCompletionStream",
        requestId,
        sessionId,
        model: typeof request.model === "string" ? request.model : undefined,
        baseURL: debug?.baseURL,
        durationMs: Date.now() - startedAtMs,
        params: { ...debug?.params, options: summarizeCompletionOptions(attemptOptions) },
        request: streamRequest,
        response,
      });
      return {
        ...(response as Omit<CompletionResponse, "timing">),
        timing: {
          llmTimeMs: Math.max(0, Date.now() - startedAtMs),
          ttftMs: null,
          decodeTimeMs: 0,
        },
      };
    }

    let content = "";
    let reasoningContent = "";
    let refusal: string | null = null;
    let usage: ModelUsage | null = null;
    let streamCompleted = false;
    let finishReason: string | null = null;
    const responseChunks: unknown[] = [];
    const toolCallsByIndex = new Map<
      number,
      {
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }
    >();

    let previewText = "";
    let contentTokens = 0;
    let lastSnapshotAt: number | undefined;
    let snapshotTimer: ReturnType<typeof setTimeout> | undefined;
    let succeeded = false;
    const publishSnapshot = () => {
      snapshotTimer = undefined;
      lastSnapshotAt = Date.now();
      this.emitLlmStreamProgress(requestId, startedAt, estimatedTokens, "update", sessionId, undefined, content);
    };
    // Tool deltas disable the TUI preview but still belong to this assistant turn.
    const emitDelta = streamAssistant ? this.onAssistantDelta : undefined;
    const trackText = (value: unknown, source?: "content" | "reasoning") => {
      if (typeof value !== "string" || value.length === 0) {
        return;
      }
      const tokens = this.estimateStreamTokens(value);
      estimatedTokens += tokens;
      if (tokens > 0 && firstTokenAtMs === undefined) firstTokenAtMs = Date.now();
      if (source === "content") contentTokens += tokens;
      if (source) {
        previewText += value;
      }
      if (streamAssistant && contentTokens > 500) {
        if (snapshotTimer === undefined) {
          const delay = lastSnapshotAt === undefined ? 0 : 100 - (Date.now() - lastSnapshotAt);
          if (delay <= 0) publishSnapshot();
          else snapshotTimer = setTimeout(publishSnapshot, delay);
        }
        return;
      }
      this.emitLlmStreamProgress(requestId, startedAt, estimatedTokens, "update", sessionId, previewText);
    };

    try {
      const iterator = (response as AsyncIterable<Record<string, unknown>>)[Symbol.asyncIterator]();
      for (;;) {
        const item = await attempt.waitFor(iterator.next());
        if (item.done) {
          break;
        }
        const chunk = item.value;
        attempt.receivedChunk();
        if (debug?.enabled) {
          responseChunks.push(chunk);
        }
        if ("usage" in chunk && chunk.usage != null) {
          usage = chunk.usage as ModelUsage;
          streamCompleted = true;
        }

        const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
        for (const choice of choices) {
          if (isUsageRecord(choice) && choice.finish_reason != null) {
            streamCompleted = true;
            if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;
          }
          const delta = isUsageRecord(choice) && isUsageRecord(choice.delta) ? choice.delta : null;
          if (!delta) {
            continue;
          }

          // A tool delta can arrive with the first long text or after a provisional answer.
          const rawToolCalls = delta.tool_calls;
          if (streamAssistant && Array.isArray(rawToolCalls) && rawToolCalls.length > 0) {
            streamAssistant = false;
            clearTimeout(snapshotTimer);
            if (lastSnapshotAt !== undefined) {
              this.emitLlmStreamProgress(requestId, startedAt, estimatedTokens, "update", sessionId, previewText);
            }
          }
          const contentDelta = delta.content;
          if (typeof contentDelta === "string") {
            content += contentDelta;
            if (contentDelta && sessionId) emitDelta?.("content", contentDelta, sessionId);
            trackText(contentDelta, "content");
          }

          const reasoningDelta = delta.reasoning_content ?? delta.reasoning;
          if (typeof reasoningDelta === "string") {
            reasoningContent += reasoningDelta;
            if (reasoningDelta && sessionId) emitDelta?.("reasoning", reasoningDelta, sessionId);
            trackText(reasoningDelta, "reasoning");
          }

          if (typeof delta.refusal === "string") {
            refusal = `${refusal ?? ""}${delta.refusal}`;
            trackText(delta.refusal);
          }

          if (Array.isArray(rawToolCalls)) {
            for (const rawToolCall of rawToolCalls) {
              if (!isUsageRecord(rawToolCall)) {
                continue;
              }
              const index = typeof rawToolCall.index === "number" ? rawToolCall.index : toolCallsByIndex.size;
              const current = toolCallsByIndex.get(index) ?? {};
              if (typeof rawToolCall.id === "string") {
                current.id = rawToolCall.id;
              }
              if (typeof rawToolCall.type === "string") {
                current.type = rawToolCall.type;
              }
              const rawFunction = isUsageRecord(rawToolCall.function) ? rawToolCall.function : null;
              if (rawFunction) {
                current.function = current.function ?? {};
                if (typeof rawFunction.name === "string") {
                  current.function.name = `${current.function.name ?? ""}${rawFunction.name}`;
                  trackText(rawFunction.name);
                }
                if (typeof rawFunction.arguments === "string") {
                  current.function.arguments = `${current.function.arguments ?? ""}${rawFunction.arguments}`;
                  trackText(rawFunction.arguments);
                }
              }
              toolCallsByIndex.set(index, current);
            }
          }
        }
      }
      // The SDK may end iteration without throwing when the caller cancels.
      this.throwIfAborted(outerSignal);
      if (!streamCompleted) {
        throw new LlmStreamDisconnectedError();
      }
      succeeded = true;
    } catch (streamError) {
      if (this.isAbortLikeError(streamError)) throw streamError;
      this.logChatCompletionDebug(debug, {
        timestamp: new Date().toISOString(),
        location: debug?.location ?? "SessionManager.createChatCompletionStream:stream",
        requestId,
        sessionId,
        model: typeof request.model === "string" ? request.model : undefined,
        baseURL: debug?.baseURL,
        durationMs: Date.now() - startedAtMs,
        params: { ...debug?.params, options: summarizeCompletionOptions(attemptOptions) },
        request: streamRequest,
        responseChunks,
        error: normalizeDebugError(streamError),
      });
      logApiError({
        timestamp: new Date().toISOString(),
        location: "SessionManager.createChatCompletionStream:stream",
        requestId,
        sessionId,
        model: typeof request.model === "string" ? request.model : undefined,
        error: getLlmErrorDetails(streamError),
        request: streamRequest,
      });
      throw streamError;
    } finally {
      attempt.dispose(!succeeded);
      clearTimeout(snapshotTimer);
      completedAtMs = Date.now();
      const finalContent = succeeded && streamAssistant && lastSnapshotAt !== undefined ? content : undefined;
      this.emitLlmStreamProgress(requestId, startedAt, estimatedTokens, "end", sessionId, undefined, finalContent);
    }

    const toolCalls = Array.from(toolCallsByIndex.entries())
      .sort(([left], [right]) => left - right)
      .map(([, toolCall]) => toolCall);
    const normalizedToolCalls = this.normalizeLlmToolCalls(toolCalls);
    const message: Record<string, unknown> = { content };
    if (normalizedToolCalls) {
      message.tool_calls = normalizedToolCalls;
    }
    if (reasoningContent.length > 0) {
      message.reasoning_content = reasoningContent;
    }
    if (refusal != null) {
      message.refusal = refusal;
    }

    const finalResponse = {
      choices: [{ message, finish_reason: finishReason }],
      usage,
      timing: {
        llmTimeMs: Math.max(0, completedAtMs - startedAtMs),
        ttftMs: firstTokenAtMs === undefined ? null : Math.max(0, firstTokenAtMs - startedAtMs),
        decodeTimeMs: firstTokenAtMs === undefined ? 0 : Math.max(0, completedAtMs - firstTokenAtMs),
      },
    };
    this.logChatCompletionDebug(debug, {
      timestamp: new Date().toISOString(),
      location: debug?.location ?? "SessionManager.createChatCompletionStream",
      requestId,
      sessionId,
      model: typeof request.model === "string" ? request.model : undefined,
      baseURL: debug?.baseURL,
      durationMs: Date.now() - startedAtMs,
      params: { ...debug?.params, options: summarizeCompletionOptions(attemptOptions) },
      request: streamRequest,
      responseChunks,
      response: finalResponse,
    });
    return finalResponse;
  }

  private logChatCompletionDebug(
    debug: ChatCompletionDebugOptions | undefined,
    entry: Parameters<typeof logOpenAIChatCompletionDebug>[0]
  ): void {
    if (!debug?.enabled) {
      return;
    }
    logOpenAIChatCompletionDebug(entry);
  }

  async identifyMatchingSkillNames(
    skills: SkillInfo[],
    userPrompt: string,
    options?: { signal?: AbortSignal; sessionId?: string }
  ): Promise<string[]> {
    this.throwIfAborted(options?.signal);
    let systemPrompt = `When users ask you to perform tasks, check if any of the available skills match the goal and situation. Skills provide specialized capabilities and domain knowledge.\n
Response in JSON format:
\`\`\`
{
  "skillNames": ["", ...]
}
\`\`\`\n
If none of the available skills match, respond with an empty array, i.e. \`{"skillNames": []}\`.\n
`;
    const simpleSkills = skills
      .filter((x) => !x.isLoaded && x.allowImplicitInvocation !== false)
      .map((x) => {
        return { name: x.name, description: x.description };
      });
    if (simpleSkills.length === 0) {
      return [];
    }
    const candidateSkillNames = new Set(simpleSkills.map((skill) => skill.name));

    const { client, model, baseURL, debugLogEnabled } = this.createOpenAIClient();
    if (!client) {
      return [];
    }

    const agentInstructions = this.loadAgentInstructions();
    if (agentInstructions) {
      systemPrompt += `Use the current agent instructions as additional context when deciding which skills match:\n
<agent-instructions>
${agentInstructions}
</agent-instructions>\n
`;
    }
    systemPrompt += "The candidate skills are as follows:\n\n";
    systemPrompt += "```\n" + JSON.stringify(simpleSkills, null, 2) + "\n```";

    try {
      const response = await this.createChatCompletionStream(
        client,
        {
          model,
          temperature: 0.1,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          response_format: { type: "json_object" },
        },
        options?.signal ? { signal: options.signal } : undefined,
        options?.sessionId,
        {
          enabled: debugLogEnabled,
          location: "SessionManager.identifyMatchingSkillNames",
          baseURL,
          params: { purpose: "skill-matching", temperature: 0.1 },
        }
      );
      this.throwIfAborted(options?.signal);

      const rawContent = response.choices?.[0]?.message?.content;
      const content = typeof rawContent === "string" ? rawContent : "";
      if (!content) {
        return [];
      }

      const parsed = JSON.parse(content);
      if (parsed && Array.isArray(parsed.skillNames)) {
        return parsed.skillNames.filter(
          (skillName: unknown): skillName is string =>
            typeof skillName === "string" && candidateSkillNames.has(skillName)
        );
      }

      return [];
    } catch (error) {
      if (this.isAbortLikeError(error) || options?.signal?.aborted) {
        throw error;
      }
      return [];
    }
  }

  private getSkillScanRoots(): Array<{ root: string; displayRoot: string }> {
    const homeDir = os.homedir();
    return [
      { root: path.join(this.projectRoot, ".deepcode", "skills"), displayRoot: "./.deepcode/skills" },
      { root: path.join(this.projectRoot, ".agents", "skills"), displayRoot: "./.agents/skills" },
      { root: path.join(homeDir, ".deepcode", "skills"), displayRoot: "~/.deepcode/skills" },
      { root: path.join(homeDir, ".agents", "skills"), displayRoot: "~/.agents/skills" },
      { root: this.getBundledSkillsRoot(), displayRoot: "bundled:" },
    ];
  }

  private getBundledSkillsRoot(): string {
    const extensionRoot = getExtensionRoot();
    const sourceRoot = path.join(extensionRoot, "templates", "skills", "bundled");

    // Source check keeps local development/tests on the checked-in templates.
    if (fs.existsSync(path.join(extensionRoot, "src", "session.ts")) && fs.existsSync(sourceRoot)) {
      return sourceRoot;
    }

    // In the published bundle, getExtensionRoot() resolves to dist/ and
    // bundled skills are copied to dist/bundled/ (not dist/templates/skills/bundled/).
    const distRoot = path.join(extensionRoot, "bundled");
    return fs.existsSync(distRoot) ? distRoot : sourceRoot;
  }

  async listSkills(sessionId?: string): Promise<SkillInfo[]> {
    const skillRoots = this.getSkillScanRoots();
    const enabledSkills = this.getResolvedSettings().enabledSkills ?? {};
    const skillsByName = new Map<string, SkillInfo>();

    const collectSkills = (root: string, displayRoot: string): SkillInfo[] => {
      if (!fs.existsSync(root)) {
        return [];
      }
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        return [];
      }

      const results: SkillInfo[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) {
          continue;
        }
        const skillName = entry.name;
        const skillPath = path.join(root, skillName, "SKILL.md");
        try {
          if (!fs.existsSync(skillPath)) {
            continue;
          }
          const stat = fs.statSync(skillPath);
          if (!stat.isFile()) {
            continue;
          }
        } catch {
          continue;
        }
        const displayPath =
          displayRoot === "bundled:" ? `bundled:${skillName}/SKILL.md` : `${displayRoot}/${skillName}/SKILL.md`;
        const skill = this.readSkillInfo(skillPath, displayPath, skillName);
        if (enabledSkills[skill.name] === false) {
          continue;
        }
        results.push(skill);
      }
      return results;
    };

    for (const { root, displayRoot } of skillRoots) {
      for (const skill of collectSkills(root, displayRoot)) {
        if (!skillsByName.has(skill.name)) {
          skillsByName.set(skill.name, skill);
        }
      }
    }

    if (sessionId) {
      const loadedSkillKeys = this.getLoadedSkillKeys(sessionId);
      for (const skill of skillsByName.values()) {
        if (loadedSkillKeys.has(this.getSkillKey(skill)) || loadedSkillKeys.has(this.getSkillKeyByName(skill.name))) {
          skill.isLoaded = true;
        }
      }
    }

    return Array.from(skillsByName.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  private resolveSkillPath(skillPath: string): string {
    if (skillPath.startsWith("bundled:")) {
      const relativePath = skillPath.slice("bundled:".length);
      const root = this.getBundledSkillsRoot();
      const resolvedPath = path.resolve(root, relativePath);
      const resolvedRoot = path.resolve(root);
      if (resolvedPath === resolvedRoot || !resolvedPath.startsWith(`${resolvedRoot}${path.sep}`)) {
        return path.join(root, "__invalid_bundled_skill__");
      }
      return resolvedPath;
    }
    if (skillPath.startsWith("~/")) {
      return path.join(os.homedir(), skillPath.slice(2));
    }
    if (skillPath.startsWith("~\\")) {
      return path.join(os.homedir(), skillPath.slice(2));
    }
    if (skillPath.startsWith("./")) {
      return path.join(this.projectRoot, skillPath.slice(2));
    }
    if (skillPath.startsWith(".\\")) {
      return path.join(this.projectRoot, skillPath.slice(2));
    }
    if (path.isAbsolute(skillPath)) {
      return skillPath;
    }
    return path.join(os.homedir(), skillPath);
  }

  private buildSkillPrompt(skill: SkillInfo): string {
    const skillPath = this.resolveSkillPath(skill.path);
    return buildSkillDocumentsPrompt([
      {
        name: skill.name,
        content: fs.readFileSync(skillPath, "utf8"),
        path: skillPath,
        skillFilePath: skillPath,
      },
    ]);
  }

  private readSkillInfo(skillPath: string, displayPath: string, fallbackName: string): SkillInfo {
    const fallbackSkill: SkillInfo = {
      name: fallbackName.replace(/_/g, "-"),
      path: displayPath,
      description: "",
    };

    try {
      const skillMd = fs.readFileSync(skillPath, "utf8");
      const parsed = matter(skillMd);
      const metadata = parsed.data.metadata;
      const allowImplicitInvocation =
        metadata &&
        typeof metadata === "object" &&
        !Array.isArray(metadata) &&
        (metadata as Record<string, unknown>)["allow-implicit-invocation"] === false
          ? false
          : undefined;
      return {
        name:
          typeof parsed.data.name === "string" && parsed.data.name.trim()
            ? parsed.data.name.trim()
            : fallbackSkill.name,
        path: displayPath,
        description: typeof parsed.data.description === "string" ? parsed.data.description.trim() : "",
        allowImplicitInvocation,
      };
    } catch {
      return fallbackSkill;
    }
  }

  private getSkillKey(skill: Pick<SkillInfo, "path">): string {
    return `path:${skill.path}`;
  }

  private getSkillKeyByName(name: string): string {
    return `name:${name}`;
  }

  private getLoadedSkillKeys(sessionId: string): Set<string> {
    const loadedSkillKeys = new Set<string>();
    for (const message of this.listSessionMessages(sessionId)) {
      if ((message.role !== "system" && message.role !== "tool") || !message.meta?.skill) {
        continue;
      }
      loadedSkillKeys.add(this.getSkillKey(message.meta.skill));
      loadedSkillKeys.add(this.getSkillKeyByName(message.meta.skill.name));
    }
    return loadedSkillKeys;
  }

  private dedupeSkills(skills?: SkillInfo[]): SkillInfo[] | undefined {
    if (!skills || skills.length === 0) {
      return undefined;
    }

    const dedupedSkills = new Map<string, SkillInfo>();
    for (const skill of skills) {
      if (!skill?.name || !skill?.path) {
        continue;
      }
      const key = this.getSkillKey(skill);
      const existingSkill = dedupedSkills.get(key);
      dedupedSkills.set(key, {
        ...existingSkill,
        ...skill,
        description: skill.description ?? existingSkill?.description ?? "",
        isLoaded: Boolean(existingSkill?.isLoaded || skill.isLoaded),
      });
    }

    return Array.from(dedupedSkills.values());
  }

  private async normalizeSkills(skills?: SkillInfo[], sessionId?: string): Promise<SkillInfo[] | undefined> {
    const dedupedSkills = this.dedupeSkills(skills);
    if (!dedupedSkills || dedupedSkills.length === 0) {
      return undefined;
    }

    const availableSkills = await this.listSkills(sessionId);
    const availableSkillsByKey = new Map<string, SkillInfo>();
    for (const skill of availableSkills) {
      availableSkillsByKey.set(this.getSkillKey(skill), skill);
      availableSkillsByKey.set(this.getSkillKeyByName(skill.name), skill);
    }

    return dedupedSkills.map((skill) => {
      const matchedSkill =
        availableSkillsByKey.get(this.getSkillKey(skill)) ??
        availableSkillsByKey.get(this.getSkillKeyByName(skill.name));
      if (!matchedSkill) {
        return skill;
      }
      return {
        ...matchedSkill,
        ...skill,
        description: matchedSkill.description || skill.description,
        isLoaded: Boolean(matchedSkill.isLoaded || skill.isLoaded),
      };
    });
  }

  private appendSkillMessages(sessionId: string, skills?: SkillInfo[]): void {
    if (!skills || skills.length === 0) {
      return;
    }

    for (const skill of skills) {
      if (skill.isLoaded) {
        continue;
      }
      const skillPrompt = this.buildSkillPrompt(skill);
      const skillMessage = this.buildSkillMessage(sessionId, skillPrompt, skill);
      this.appendSessionMessage(sessionId, skillMessage);
      this.onAssistantMessage(skillMessage, true);
    }
  }

  private listPreloadedSkillCatalog(sessionId: string): Array<{ name: string; description: string }> {
    const entries = new Map<string, { name: string; description: string }>();
    for (const message of this.listSessionMessages(sessionId)) {
      if (message.role !== "system") {
        continue;
      }
      const catalog = message.meta?.skillCatalog;
      if (!Array.isArray(catalog)) {
        continue;
      }
      for (const entry of catalog) {
        if (!entry || typeof entry.name !== "string" || !entry.name || entries.has(entry.name)) {
          continue;
        }
        entries.set(entry.name, {
          name: entry.name,
          description: typeof entry.description === "string" ? entry.description : "",
        });
      }
    }
    return Array.from(entries.values());
  }

  private mergeSkillCatalog(
    previous: Array<{ name: string; description: string }>,
    next: Array<{ name: string; description: string }>
  ): Array<{ name: string; description: string }> {
    const merged = [...previous];
    const seen = new Set(previous.map((entry) => entry.name));
    for (const entry of next) {
      if (seen.has(entry.name)) {
        continue;
      }
      seen.add(entry.name);
      merged.push(entry);
    }
    return merged;
  }

  private appendSkillCatalogMessage(sessionId: string, skills: Array<{ name: string; description: string }>): void {
    if (skills.length === 0) {
      return;
    }
    const content = buildSkillCatalogPrompt(skills);
    const lastCatalogMessage = [...this.listSessionMessages(sessionId)]
      .reverse()
      .find((message) => message.role === "system" && Array.isArray(message.meta?.skillCatalog));
    if (lastCatalogMessage?.content === content) {
      return;
    }
    const message = this.buildSystemMessage(sessionId, content, null, false, { skillCatalog: skills });
    this.appendSessionMessage(sessionId, message);
  }

  async loadSkillByName(sessionId: string, skillName: string): Promise<ToolExecutionResult> {
    const skills = await this.listSkills(sessionId);
    const skill = skills.find((candidate) => candidate.name === skillName);
    if (!skill) {
      return {
        ok: false,
        name: "skill",
        error: `Unknown skill: ${skillName}. Check the available skills catalog for exact skill names.`,
      };
    }
    if (skill.isLoaded) {
      return {
        ok: true,
        name: "skill",
        output: `Skill already loaded: ${skill.name}.`,
      };
    }
    return {
      ok: true,
      name: "skill",
      output: this.buildSkillPrompt(skill),
      metadata: { skill: { ...skill, isLoaded: true } },
    };
  }

  getSourceRoot(): string {
    return this.worktrees.source;
  }

  getWorkingDirectory(sessionId?: string): string {
    if (!sessionId || sessionId === this.activeSessionId) return this.workingDirectory;
    const bound = this.bindings.get(sessionId);
    if (bound) return bound;
    const session = this.getSession(sessionId);
    return (
      session?.workingDirectory ?? session?.worktreePath ?? (session ? this.getSourceRoot() : this.workingDirectory)
    );
  }

  isWorktreeMissing(session: string | SessionEntry): boolean {
    const root =
      typeof session === "string"
        ? this.getWorkingDirectory(session)
        : (session.workingDirectory ?? session.worktreePath ?? this.getSourceRoot());
    return !fs.existsSync(root);
  }

  private assertAvailable(root: string) {
    if (!fs.existsSync(root) || [...this.removing].some((dir) => containsDirectory(dir, root)))
      throw new Error("This worktree is unavailable.");
  }

  listWorktrees(): Promise<WorktreeEntry[]> {
    return this.worktrees.list(this.workingDirectory);
  }

  async startWorktreeSession(root?: string): Promise<void> {
    if (root === undefined) this.assertAvailable(this.workingDirectory);
    const target =
      root === undefined ? await this.worktrees.add(this.workingDirectory) : await this.worktrees.select(root);
    this.assertAvailable(target);
    await this.initializeDirectory(target);
    this.workingDirectory = target;
    this.setActiveSessionId(null);
  }

  prepareWorktreeDelete(root: string) {
    return this.worktrees.prepareDelete(root);
  }

  async deleteWorktree(root: string, token: string): Promise<void> {
    if (this.removing.has(root)) throw new Error("Worktree deletion is already in progress.");
    this.removing.add(root);
    try {
      await this.worktrees.remove(
        root,
        token,
        async () => {
          const pending = [];
          for (const [id, dir] of this.bindings) {
            if (!containsDirectory(root, dir)) continue;
            const runtime = this.runtimes.get(id);
            runtime?.interrupt();
            this.titleControllers.get(id)?.abort();
            if (runtime?.task) pending.push(runtime.task);
            for (const key of this.liveProcessKeys) {
              const pid = this.getProcessIdFromControlKey(key);
              if (key.startsWith(id + ":") && pid !== null) this.killTrackedProcess(key, pid);
            }
          }
          await Promise.allSettled(pending);
          for (const [dir, services] of this.services) {
            if (containsDirectory(root, dir)) {
              services.mcp.disconnect();
              this.services.delete(dir);
            }
          }
        },
        () => {
          if (containsDirectory(root, this.workingDirectory)) {
            this.workingDirectory = this.getSourceRoot();
            this.setActiveSessionId(null);
          }
        }
      );
    } finally {
      this.removing.delete(root);
    }
  }

  getActiveSessionId(): string | null {
    return this.activeSessionId;
  }

  setActiveSessionId(sessionId: string | null): void {
    if (sessionId) {
      this.workingDirectory = this.getWorkingDirectory(sessionId);
      this.bindings.set(sessionId, this.workingDirectory);
    } else if (!fs.existsSync(this.workingDirectory)) this.workingDirectory = this.getSourceRoot();
    this.activeSessionId = sessionId;
    if (!this.removing.has(this.workingDirectory))
      void this.initializeDirectory(this.workingDirectory)?.catch(() => {
        // An explicit initialization or the next turn reports connection errors.
      });
    if (sessionId && !this.isWorktreeMissing(sessionId)) {
      this.restoreAgentTree(sessionId);
      this.ensureSessionRunning(sessionId);
    }
    this.notifyRuntimeChanged();
  }

  subscribeRuntime(listener: () => void): () => void {
    this.runtimeListeners.add(listener);
    return () => this.runtimeListeners.delete(listener);
  }

  private notifyRuntimeChanged(): void {
    for (const listener of this.runtimeListeners) listener();
  }

  private getRuntime(sessionId: string): SessionRuntime {
    let runtime = this.runtimes.get(sessionId);
    if (!runtime) {
      runtime = new SessionRuntime(sessionId, () => {
        this.ensureSessionRunning(sessionId);
        this.notifyRuntimeChanged();
      });
      this.runtimes.set(sessionId, runtime);
    }
    return runtime;
  }

  isSessionRunning(sessionId: string): boolean {
    return Boolean(this.runtimes.get(sessionId)?.task);
  }

  getQueuePausedReason(sessionId: string): QueuePausedReason | undefined {
    if (sessionId !== this.activeSessionId && !this.runtimes.get(sessionId)?.background) return "session_inactive";
    const pause = this.runtimes.get(sessionId)?.pausedReason;
    if (pause) return pause;
    const status = this.getSession(sessionId)?.status;
    if (status === "interrupted" || status === "failed") return status;
    if (status === "ask_permission" || status === "waiting_for_user" || status === "permission_denied")
      return "awaiting_user";
    return undefined;
  }

  listQueuedMessages(sessionId: string): QueuedMessage[] {
    return this.runtimes.get(sessionId)?.queue.list() ?? [];
  }

  getPreparingPromptId(sessionId: string): string | undefined {
    const runtime = this.runtimes.get(sessionId);
    const prompt = runtime?.preparingPrompt;
    return prompt &&
      !runtime.controller?.signal.aborted &&
      runtime.queue.canCommit(prompt) &&
      !this.getQueuePausedReason(sessionId)
      ? prompt.id
      : undefined;
  }

  enqueuePrompt(sessionId: string, content: PromptContent): QueuedMessage {
    this.assertAvailable(this.getWorkingDirectory(sessionId));
    if (this.disposed || (!this.getSession(sessionId) && !this.runtimes.get(sessionId)?.initialize))
      throw new Error("Session is not available.");
    const reason = this.getQueuePausedReason(sessionId);
    if (reason === "interrupted" || reason === "failed") this.resumeSession(sessionId);
    return this.getRuntime(sessionId).queue.enqueue(content);
  }

  removeQueuedMessage(sessionId: string, id: string): boolean {
    return this.getRuntime(sessionId).queue.remove(id);
  }

  beginQueuedMessageEdit(sessionId: string, id: string): QueuedMessage | undefined {
    return this.getRuntime(sessionId).queue.beginEdit(id);
  }

  finishQueuedMessageEdit(sessionId: string, id: string, content?: PromptContent): boolean {
    return this.getRuntime(sessionId).queue.finishEdit(id, content);
  }

  async waitForSessionIdle(sessionId: string): Promise<void> {
    await this.runtimes.get(sessionId)?.wait();
  }

  private resumeSession(sessionId: string): void {
    this.getRuntime(sessionId).pausedReason = undefined;
    this.updateSessionEntry(sessionId, (entry) => ({ ...entry, status: "pending", failReason: null }));
  }

  private ensureSessionRunning(sessionId: string): void {
    if (
      this.disposed ||
      this.isSessionRunning(sessionId) ||
      this.getQueuePausedReason(sessionId) ||
      (!this.runtimes.get(sessionId)?.queue.executable().length &&
        (!this.runtimes.get(sessionId)?.results.size || this.hasTrailingPendingToolCalls(sessionId)))
    )
      return;
    this.startBackgroundSession(sessionId);
  }

  private startBackgroundSession(sessionId: string) {
    void this.activateSession(sessionId).catch((error: unknown) => {
      if (!this.isAbortLikeError(error))
        this.onAssistantMessage(
          this.buildAssistantMessage(sessionId, `Request failed: ${describeLlmError(error)}`, null),
          false
        );
    });
  }

  private async consumeQueuedMessages(sessionId: string, signal: AbortSignal): Promise<number> {
    const runtime = this.getRuntime(sessionId);
    let consumed = 0;
    for (const queued of runtime.queue.executable()) {
      if (runtime.preparingPrompt !== queued) {
        runtime.preparingPrompt = queued;
        this.notifyRuntimeChanged();
      }
      if (!(await this.appendUserPrompt(sessionId, queued.content, signal, queued))) break;
      consumed++;
    }
    runtime.preparingPrompt = undefined;
    return consumed;
  }

  private async appendUserPrompt(
    sessionId: string,
    content: UserPromptContent,
    signal: AbortSignal,
    queued?: QueuedMessage
  ): Promise<boolean> {
    let prompt = structuredClone(content);
    const queue = this.getRuntime(sessionId).queue;
    const canCommit = () => !queued || (queue.canCommit(queued) && !this.getQueuePausedReason(sessionId));
    signal.throwIfAborted();
    if (!canCommit()) return false;
    const skills = prompt.text ? await this.listSkills(sessionId) : [];
    const names = prompt.text ? await this.identifyMatchingSkillNames(skills, prompt.text, { signal, sessionId }) : [];
    prompt.skills = await this.normalizeSkills(prompt.skills, sessionId);
    signal.throwIfAborted();
    if (!canCommit()) return false;
    prompt = this.preparePromptImages(sessionId, prompt);
    this.ensureFileHistorySession(sessionId);
    const checkpoint = this.recordUserPromptCheckpoint(sessionId);
    if (checkpoint.changedFilePaths.length)
      this.appendSessionMessage(
        sessionId,
        this.buildSystemMessage(
          sessionId,
          `Note that the user manually modified these files:\n${checkpoint.changedFilePaths.join("\n")}`
        )
      );
    this.setPromptPlanMode(sessionId, prompt);
    const message = this.buildUserMessage(sessionId, prompt);
    if (queued)
      Object.assign(message, { id: queued.id, createTime: queued.submittedAt, updateTime: queued.submittedAt });
    this.appendSessionMessage(sessionId, message);
    this.updateSessionEntry(sessionId, (entry) => ({
      ...entry,
      stats: { ...(entry.stats ?? emptySessionStats()), turns: (entry.stats?.turns ?? 0) + 1 },
    }));
    if (queued) {
      queue.remove(queued.id);
      this.onUserMessage?.(message);
    }
    this.appendSkillMessages(sessionId, prompt.skills);
    this.appendSkillCatalogMessage(
      sessionId,
      this.mergeSkillCatalog(
        this.listPreloadedSkillCatalog(sessionId),
        skills.filter((skill) => names.includes(skill.name)).map(({ name, description }) => ({ name, description }))
      )
    );
    if (this.getRuntime(sessionId).initialDelegation === content) {
      this.onUserMessage?.(message);
      return true;
    }
    this.reportNewPrompt();
    this.maybeGenerateSessionTitle(sessionId, prompt);
    await this.persistUserHistory(message);
    return true;
  }

  private setPromptPlanMode(sessionId: string, prompt: UserPromptContent): void {
    this.appendPlanModeTransitionMessages(
      sessionId,
      Boolean(this.getSession(sessionId)?.planMode),
      Boolean(prompt.planMode)
    );
    this.updateSessionEntry(sessionId, (entry) => ({ ...entry, planMode: Boolean(prompt.planMode) }));
  }

  addSessionSystemMessage(sessionId: string, content: string, visible?: boolean, meta?: MessageMeta): void {
    const message = this.buildSystemMessage(sessionId, content, null, visible, meta);
    if (sessionId) {
      if (this.isSessionRunning(sessionId) || this.hasTrailingPendingToolCalls(sessionId)) {
        this.getRuntime(sessionId).deferredMessages.push(message);
      } else this.appendSessionMessage(sessionId, message);
    }
    this.onAssistantMessage(message, false);
  }

  private flushDeferredSystemMessages(sessionId: string): void {
    const pending = this.runtimes.get(sessionId)?.deferredMessages;
    if (!pending?.length || !this.getSession(sessionId) || this.hasTrailingPendingToolCalls(sessionId)) return;
    for (const message of pending.splice(0)) this.appendSessionMessage(sessionId, message);
  }

  async handleUserPrompt(userPrompt: UserPromptContent, options: { sessionId?: string } = {}): Promise<void> {
    const sessionId = this.activeSessionId;
    try {
      if (
        options.sessionId !== undefined ||
        !sessionId ||
        (!this.getSession(sessionId) && !this.runtimes.get(sessionId)?.initialize)
      ) {
        await this.createSession(userPrompt, undefined, options.sessionId);
      } else await this.replySession(sessionId, userPrompt);
    } catch (error) {
      if (!this.isAbortLikeError(error)) throw error;
    }
  }

  async createSession(
    userPrompt: UserPromptContent,
    controller?: AbortController,
    requestedSessionId?: string
  ): Promise<string> {
    controller?.signal.throwIfAborted();
    for (const [index, url] of (userPrompt.imageUrls ?? []).entries()) {
      if (url.startsWith("data:")) this.decodePersistedPromptImage(url, index);
    }
    const sessionId = requestedSessionId?.toLowerCase() ?? crypto.randomUUID();
    if (!isValidSessionId(sessionId)) throw new Error(`Invalid session ID: "${sessionId}". Must be a valid UUID.`);
    if (requestedSessionId !== undefined) assertSessionIdAvailable(sessionId);
    this.assertAvailable(this.workingDirectory);
    this.bindings.set(sessionId, this.workingDirectory);
    this.activeSessionId = sessionId;
    const runtime = this.getRuntime(sessionId);
    runtime.initialize = async (signal) => {
      if (requestedSessionId !== undefined) assertSessionIdAvailable(sessionId);
      return this.initializeSession(sessionId, userPrompt, signal);
    };
    const special = userPrompt.isAnswers || hasUserPermissionReplies(userPrompt);
    const running = this.activateSession(sessionId, controller, special ? userPrompt : undefined);
    if (!special) runtime.queue.enqueue(userPrompt);
    await running;
    return sessionId;
  }

  private directoryBinding() {
    const root = this.projectRoot;
    // Only a launch from a subdirectory needs a separate execution path.
    const checkout = this.worktrees.checkoutFor(root);
    return checkout === root ? { worktreePath: root } : { worktreePath: checkout, workingDirectory: root };
  }

  private initializeSession(
    sessionId: string,
    userPrompt: UserPromptContent,
    signal: AbortSignal,
    subagent?: SubagentInfo
  ): void {
    signal.throwIfAborted();
    const originalSummary = userPrompt.text ? userPrompt.text.slice(0, 100) : "[Image Prompt]";
    this.ensureFileHistorySession(sessionId);
    const now = new Date().toISOString();
    const entry: SessionEntry = {
      id: sessionId,
      ...this.directoryBinding(),
      usingPlus: this.createOpenAIClient().usingPlus === true,
      subagent,
      summary: subagent?.description ?? originalSummary,
      assistantReply: null,
      assistantThinking: null,
      assistantRefusal: null,
      toolCalls: null,
      status: "pending",
      failReason: null,
      usage: null,
      usagePerModel: null,
      stats: emptySessionStats(),
      activeTokens: 0,
      createTime: now,
      updateTime: now,
      processes: null,
      planMode: false,
      autoTitlePending: !subagent,
    };
    this.insertSession(entry);

    const promptToolOptions = this.getPromptToolOptions(sessionId);
    const systemPrompt = getSystemPrompt(this.projectRoot, promptToolOptions);
    const systemMessage = this.buildSystemMessage(sessionId, systemPrompt);
    this.appendSessionMessage(sessionId, systemMessage);

    const runtimeContextMessage = this.buildSystemMessage(
      sessionId,
      getRuntimeContext(
        this.projectRoot,
        promptToolOptions.model,
        this.getResolvedSettings().permissions?.addWorkingDirs
      )
    );
    this.appendSessionMessage(sessionId, runtimeContextMessage);

    const agentInstructions = this.loadAgentInstructions();
    if (agentInstructions) {
      const instructionsMessage = this.buildSystemMessage(sessionId, agentInstructions);
      this.appendSessionMessage(sessionId, instructionsMessage);
    }
  }

  async replySession(sessionId: string, userPrompt: UserPromptContent, controller?: AbortController): Promise<void> {
    if (!this.getSession(sessionId) && !this.runtimes.get(sessionId)?.initialize) {
      await this.createSession(userPrompt, controller);
      return;
    }
    controller?.signal.throwIfAborted();
    if (userPrompt.permissions?.length)
      assertCurrentPermissionReplies(this.listSessionMessages(sessionId), userPrompt.permissions);
    const directory = this.getWorkingDirectory(sessionId);
    this.assertAvailable(directory);
    this.workingDirectory = directory;
    this.bindings.set(sessionId, this.workingDirectory);
    this.activeSessionId = sessionId;
    if (!this.runtimes.has(sessionId)) this.restoreAgentTree(sessionId);
    if (!hasUserPermissionReplies(userPrompt) && !userPrompt.isAnswers && !this.isContinuePrompt(userPrompt)) {
      const abort = () => {
        if (this.runtimes.get(sessionId)?.pausedReason !== "interrupted") this.interruptSession(sessionId);
      };
      controller?.signal.addEventListener("abort", abort, { once: true });
      try {
        if (this.getSession(sessionId)?.status === "waiting_for_user") this.resumeSession(sessionId);
        this.enqueuePrompt(sessionId, userPrompt);
        await this.waitForSessionIdle(sessionId);
      } finally {
        controller?.signal.removeEventListener("abort", abort);
      }
    } else {
      if (
        this.isContinuePrompt(userPrompt) &&
        !hasUserPermissionReplies(userPrompt) &&
        this.getQueuePausedReason(sessionId) === "awaiting_user"
      ) {
        throw new Error(`Cannot continue: ${getSessionWaitReason(this.getSession(sessionId)?.status)}`);
      }
      await this.waitForSessionIdle(sessionId);
      this.resumeSession(sessionId);
      await this.activateSession(sessionId, controller, userPrompt);
    }
  }

  private applyPermissionGrants(sessionId: string, reply: PermissionReply): void {
    appendProjectPermissionAllows(this.projectRoot, reply.alwaysAllows, {
      inheritedPermissions: this.getResolvedSettings().permissions,
    });
    if (!reply.sessionAllows?.length) return;
    const grants = this.sessionPermissionAllows.get(sessionId) ?? new Set<PermissionScope>();
    for (const scope of reply.sessionAllows) {
      if (PERMISSION_SCOPES.includes(scope)) grants.add(scope);
    }
    if (grants.size) this.sessionPermissionAllows.set(sessionId, grants);
  }

  private computeToolPermissions(
    sessionId: string,
    toolCalls: unknown[],
    replies: UserToolPermission[] = []
  ): PermissionPlan {
    const plan = computeToolCallPermissions({
      sessionId,
      projectRoot: this.projectRoot,
      toolCalls,
      settings: this.getResolvedSettings().permissions,
      forceAskScopes: this.getSession(sessionId)?.planMode ? PLAN_MODE_FORCE_ASK_SCOPES : undefined,
      sessionAllows: this.sessionPermissionAllows.get(sessionId),
      readPermissionExemptPaths: this.getReadPermissionExemptPaths(sessionId),
      resolveSnippetPath: (id, snippetId) => getSnippet(id, snippetId)?.filePath,
    });
    const answeredIds = new Set(replies.map((reply) => reply.toolCallId));
    return {
      ...plan,
      askPermissions: plan.askPermissions.filter((request) => !answeredIds.has(request.toolCallId)),
    };
  }

  private isContinuePrompt(userPrompt: UserPromptContent): boolean {
    return (
      typeof userPrompt.text === "string" &&
      userPrompt.text.trim() === "/continue" &&
      (!userPrompt.imageUrls || userPrompt.imageUrls.length === 0) &&
      (!userPrompt.skills || userPrompt.skills.length === 0)
    );
  }

  async activateSession(
    sessionId: string,
    controller?: AbortController,
    permissionPrompt?: UserPromptContent
  ): Promise<void> {
    const root = this.getWorkingDirectory(sessionId);
    this.assertAvailable(root);
    this.bindings.set(sessionId, root);
    const runtime = this.getRuntime(sessionId);
    return this.executionRoot.run(root, () =>
      this.delegatedClient.run(runtime.client, async () => {
        try {
          await this.runTurn(sessionId, controller, permissionPrompt);
        } finally {
          if (runtime.background && !this.isSessionRunning(sessionId)) {
            this.settleSubagent(sessionId);
          }
        }
      })
    );
  }

  private runTurn(sessionId: string, controller?: AbortController, permissionPrompt?: UserPromptContent) {
    const runtime = this.getRuntime(sessionId);
    const needsInput = !permissionPrompt && Boolean(runtime.initialize || runtime.queue.executable().length);
    return runtime.run(async (controller) => {
      try {
        controller.signal.throwIfAborted();
        const child = runtime.initialize ? undefined : this.getSession(sessionId)?.subagent;
        if (child) this.beginSubagentRun(sessionId);
        if (needsInput) {
          runtime.preparingPrompt = runtime.queue.executable()[0];
          this.notifyRuntimeChanged();
        }
        await this.initializeDirectory(this.projectRoot);
        await this.createOpenAIClient.prepare?.(controller.signal);
        controller.signal.throwIfAborted();
        await runtime.initialize?.(controller.signal);
        runtime.initialize = undefined;
        if (!child)
          this.updateSessionEntry(sessionId, (entry) => ({
            ...entry,
            status: "pending",
            failReason: null,
            askPermissions: undefined,
          }));
        if (runtime.initialDelegation) {
          try {
            await this.appendUserPrompt(sessionId, runtime.initialDelegation, controller.signal);
          } finally {
            runtime.initialDelegation = undefined;
          }
        }
        if (permissionPrompt) {
          this.applyPermissionGrants(sessionId, permissionPrompt);
          this.setPromptPlanMode(sessionId, permissionPrompt);
        }
        // New instructions supersede unfinished tool calls. Only explicit continuation or
        // permission replies may resume those calls before accepting more input.
        if (!permissionPrompt || !this.hasTrailingPendingToolCalls(sessionId)) {
          if (permissionPrompt && !this.isContinuePrompt(permissionPrompt))
            await this.appendUserPrompt(sessionId, permissionPrompt, controller.signal);
          const consumed = await this.consumeQueuedMessages(sessionId, controller.signal);
          if (needsInput && !consumed) {
            if (runtime.background && this.getSession(sessionId)?.status === "pending")
              this.updateSessionEntry(sessionId, (entry) => {
                // Withdrawing a draft during preparation must not re-send the old reply.
                if (entry.subagent && child && child.delivery !== "pending") {
                  entry.subagent.runId = child.runId;
                  entry.subagent.delivery = entry.subagent.pendingResults?.length ? "ready" : undefined;
                  entry.subagent.ownerPid = undefined;
                }
                return { ...entry, status: "completed" };
              });
            return;
          }
        }
        if (this.getQueuePausedReason(sessionId)) return;
        await this.runSessionIterations(sessionId, controller, permissionPrompt);
      } catch (error) {
        this.recordSessionFailure(sessionId, error, controller.signal);
        throw error;
      } finally {
        this.flushDeferredSystemMessages(sessionId);
      }
    }, controller);
  }

  private recordSessionFailure(sessionId: string, error: unknown, signal: AbortSignal): void {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return;
    const aborted = this.isAbortLikeError(error) || signal.aborted;
    // An input submitted after abort already resumed the queue; the old run must not pause it again.
    if (signal.aborted && !runtime.pausedReason) return;
    runtime.pausedReason = aborted ? "interrupted" : "failed";
    const reason = aborted ? "interrupted" : describeLlmError(error);
    this.updateSessionEntry(sessionId, (entry) => ({
      ...entry,
      status: aborted ? "interrupted" : "failed",
      failReason: reason,
      updateTime: new Date().toISOString(),
    }));
  }

  private async runSessionIterations(
    sessionId: string,
    sessionController: AbortController,
    permissionPrompt?: UserPromptContent
  ): Promise<void> {
    const startedAt = Date.now();
    const { client, usingPlus, configurationError, notify, env } = this.createOpenAIClient();
    const now = new Date().toISOString();
    rebuildSessionStateFromHistory(sessionId, this.listSessionMessages(sessionId));

    this.updateSessionEntry(sessionId, (entry) => ({ ...entry, usingPlus: usingPlus === true }));
    if (!client) {
      this.updateSessionEntry(sessionId, (entry) => ({
        ...entry,
        status: "failed",
        failReason: configurationError ?? "API key not found",
        updateTime: now,
      }));
      this.onAssistantMessage(
        this.buildAssistantMessage(
          sessionId,
          configurationError ??
            "API key not found. Please configure ~/.deepcode/settings.json or ./.deepcode/settings.json.",
          null
        ),
        false
      );
      this.maybeNotifySessionStatus(sessionId, notify, startedAt, env);
      return;
    }

    if (sessionController.signal.aborted) {
      this.updateSessionEntry(sessionId, (entry) => ({
        ...entry,
        status: "interrupted",
        failReason: "interrupted",
        updateTime: now,
      }));
      this.maybeNotifySessionStatus(sessionId, notify, startedAt, env);
      return;
    }

    this.updateSessionEntry(sessionId, (entry) => ({
      ...entry,
      status: "processing",
      updateTime: now,
    }));

    try {
      const maxIterations = 80000; // about 1K RMB cost
      let toolCalls: unknown[] | null = null;

      for (let iteration = 0; iteration < maxIterations; iteration++) {
        let iterationToolTimeMs = 0;
        if (this.isInterrupted(sessionId)) {
          return;
        }

        const session = this.getSession(sessionId);
        if (session == null || session.status === "interrupted" || session.status === "failed") {
          return;
        }

        const pendingToolCallMessage = this.messageConverter.getTrailingPendingToolCallMessage(
          this.listSessionMessages(sessionId)
        );
        if (pendingToolCallMessage.toolCalls.length > 0) {
          const plan = this.computeToolPermissions(
            sessionId,
            pendingToolCallMessage.toolCalls,
            permissionPrompt?.permissions
          );
          if (plan.askPermissions.length) {
            this.updateSessionEntry(sessionId, (entry) => ({
              ...entry,
              status: "ask_permission",
              failReason: null,
              askPermissions: plan.askPermissions,
              toolCalls: pendingToolCallMessage.toolCalls,
              updateTime: new Date().toISOString(),
            }));
            return;
          }
          const toolAppendResult = await this.appendToolMessages(sessionId, pendingToolCallMessage.toolCalls, {
            permissionOverrides: permissionPrompt?.permissions,
            messagePermissions: plan.permissions,
          });
          iterationToolTimeMs += toolAppendResult.toolTimeMs;
          await this.appendDeferredPermissionPrompt(sessionId, permissionPrompt, sessionController);
          // Permission replies are one-shot: do not reuse decisions or append the deferred user prompt again on later tool-call batches.
          permissionPrompt = undefined;
          if (this.isInterrupted(sessionId)) {
            return;
          }
          if (
            toolAppendResult.waitingForUser ||
            getCurrentToolCallBatch(this.listSessionMessages(sessionId)).questions.length
          ) {
            this.updateSessionEntry(sessionId, (entry) => ({
              ...entry,
              toolCalls: pendingToolCallMessage.toolCalls,
              status: "waiting_for_user",
              updateTime: new Date().toISOString(),
            }));
            return;
          }
        }

        if (this.getQueuePausedReason(sessionId)) return;
        this.flushDeferredSystemMessages(sessionId);
        const consumed =
          this.consumeSubagentResults(sessionId) +
          (await this.consumeQueuedMessages(sessionId, sessionController.signal));
        // A queued prompt can be edited or removed while preparation is awaiting I/O.
        // A finished reply needs actual new input before requesting another completion.
        if (iteration > 0 && !toolCalls && consumed === 0) return;
        this.throwIfAborted(sessionController.signal);
        if (this.getQueuePausedReason(sessionId)) return;
        if (session.status === "waiting_for_agent")
          this.updateSessionEntry(sessionId, (entry) => ({ ...entry, status: "processing" }));
        const model = this.createOpenAIClient().model;
        const response = await this.requestSessionCompletion(sessionId, sessionController.signal, iteration);

        const message = response.choices?.[0]?.message;
        const rawContent = message?.content;
        const content = typeof rawContent === "string" ? rawContent : "";
        const rawToolCalls = (message as { tool_calls?: unknown[] } | undefined)?.tool_calls ?? null;
        toolCalls = this.normalizeLlmToolCalls(rawToolCalls, sessionId);
        const rawThinking = (message as { reasoning_content?: unknown } | undefined)?.reasoning_content;
        const thinking = typeof rawThinking === "string" ? rawThinking : null;
        const refusal = (message as { refusal?: string } | undefined)?.refusal ?? null;
        // const html = content ? this.renderMarkdown(content) : "";

        if (this.isInterrupted(sessionId)) {
          return;
        }
        const reasoningSummary = await summarizeReasoning(
          this.createOpenAIClient,
          this.getResolvedSettings().experimental,
          content,
          thinking,
          this.getSession(sessionId)?.summary,
          sessionController.signal
        );
        if (this.isInterrupted(sessionId)) return;
        const assistantMessage = this.buildAssistantMessage(sessionId, content, toolCalls, thinking);
        if (reasoningSummary !== undefined) {
          assistantMessage.meta = { ...assistantMessage.meta, reasoningSummary };
        }
        const permissionPlan = toolCalls ? this.computeToolPermissions(sessionId, toolCalls) : null;
        if (permissionPlan) {
          assistantMessage.meta = {
            ...(assistantMessage.meta ?? {}),
            permissions: permissionPlan.permissions,
          };
        }
        this.appendSessionMessage(sessionId, assistantMessage);
        this.onAssistantMessage(assistantMessage, true);

        let waitingForUser = false;
        const responseUsage = response.usage ?? null;
        if (toolCalls) {
          if (permissionPlan?.askPermissions.length) {
            this.updateSessionEntry(sessionId, (entry) => ({
              ...entry,
              assistantReply: content,
              assistantThinking: thinking,
              assistantRefusal: refusal,
              toolCalls,
              usage: accumulateUsage(entry.usage, responseUsage),
              usagePerModel: accumulateUsagePerModel(entry.usagePerModel, model, responseUsage),
              stats: addCompletionStats(entry.stats, response.timing, responseUsage, iterationToolTimeMs),
              activeTokens: getTotalTokens(responseUsage),
              status: "ask_permission",
              failReason: null,
              askPermissions: permissionPlan.askPermissions,
              updateTime: new Date().toISOString(),
            }));
            return;
          }
          const toolAppendResult = await this.appendToolMessages(sessionId, toolCalls, {
            messagePermissions: permissionPlan?.permissions,
          });
          iterationToolTimeMs += toolAppendResult.toolTimeMs;
          waitingForUser = toolAppendResult.waitingForUser;
        }

        if (this.isInterrupted(sessionId)) {
          return;
        }

        this.updateSessionEntry(sessionId, (entry) => ({
          ...entry,
          assistantReply: content,
          assistantThinking: thinking,
          assistantRefusal: refusal,
          toolCalls,
          usage: accumulateUsage(entry.usage, responseUsage),
          usagePerModel: accumulateUsagePerModel(entry.usagePerModel, model, responseUsage),
          stats: addCompletionStats(entry.stats, response.timing, responseUsage, iterationToolTimeMs),
          activeTokens: getTotalTokens(responseUsage),
          status: refusal
            ? "failed"
            : waitingForUser
              ? "waiting_for_user"
              : toolCalls || this.getRuntime(sessionId).results.size
                ? "processing"
                : "completed",
          failReason: refusal ? refusal : entry.failReason,
          askPermissions: undefined,
          updateTime: new Date().toISOString(),
        }));

        if (refusal) {
          return;
        }

        if (waitingForUser) {
          return;
        }

        if (
          !toolCalls &&
          !this.getRuntime(sessionId).queue.executable().length &&
          !this.getRuntime(sessionId).results.size
        ) {
          return;
        }
      }

      this.updateSessionEntry(sessionId, (entry) => ({
        ...entry,
        status: "completed",
        updateTime: new Date().toISOString(),
      }));
      this.onAssistantMessage(
        this.buildAssistantMessage(
          sessionId,
          "The AI agent has taken several steps but hasn't reached a conclusion yet. Do you want to continue?",
          null
        ),
        false
      );
    } catch (error) {
      this.recordSessionFailure(sessionId, error, sessionController.signal);
      if (!this.isAbortLikeError(error) && !sessionController.signal.aborted)
        this.onAssistantMessage(
          this.buildAssistantMessage(sessionId, `Request failed: ${describeLlmError(error)}`, null),
          false
        );
    } finally {
      if (sessionController.signal.aborted)
        this.recordSessionFailure(sessionId, sessionController.signal.reason, sessionController.signal);
      this.maybeNotifySessionStatus(sessionId, notify, startedAt, env);
    }
  }

  private getCompactionBudget(model: string) {
    const settings = this.getResolvedSettings();
    return compactBudget(
      settings.contextWindow ?? getDefaultContextWindow(model),
      settings.autoCompactWindow,
      settings
    );
  }

  /** Derive exactly the content used by both normal and summary requests, before uploads. */
  private async prepareContext(messages: SessionMessage[], model: string, thinkingEnabled: boolean) {
    const sources = await this.attachPromptImagesForRequest(
      this.prepareSessionMessagesForRequest(
        messages
          .filter((message) => !message.compacted)
          .map((message) =>
            message.meta?.isSummary && message.role === "system"
              ? {
                  ...message,
                  role: "user" as const,
                  content: frameCompactSummary(message.content ?? ""),
                }
              : message
          )
      ),
      model,
      this.getResolvedSettings().multimodal
    );
    const converted = this.messageConverter.buildMessages(
      sources,
      thinkingEnabled,
      model,
      this.getDeepSeekFilesSettings().enabled ? "on" : this.getResolvedSettings().multimodal
    );
    return { sources, messages: converted };
  }

  private measureRequest(sessionId: string, messages: ChatCompletionMessageParam[], model: string) {
    const tools = getTools(this.getPromptToolOptions(sessionId), this.mcpToolDefinitions);
    const client = this.createOpenAIClient();
    const route = JSON.stringify([model, client.baseURL, client.thinkingEnabled, client.reasoningEffort, tools]);
    const hashes = messages.map((message) => crypto.createHash("sha256").update(JSON.stringify(message)).digest("hex"));
    const estimate = estimateRequestTokens(messages, tools);
    const anchor = this.requestUsageAnchors.get(sessionId);
    const anchored =
      anchor?.route === route &&
      anchor.hashes.length <= hashes.length &&
      anchor.hashes.every((hash, index) => hash === hashes[index]);
    const tokens = anchored ? anchor.tokens + estimate - anchor.estimate : estimate;
    return { route, hashes, estimate, tokens, bytes: estimateRequestBytes(messages) };
  }

  /** Shared file-reference recovery; it never repeats tool execution. */
  private async sendPreparedCompletion(
    sources: SessionMessage[],
    messages: ChatCompletionMessageParam[],
    extra: Record<string, unknown>,
    sessionId: string,
    signal: AbortSignal,
    location: string
  ) {
    const { client, model, apiKey, baseURL, temperature, thinkingEnabled, reasoningEffort, debugLogEnabled } =
      this.createOpenAIClient();
    if (!client) throw new Error("No model client is configured.");
    const files = this.getDeepSeekFilesSettings();
    if (files.enabled && !apiKey) throw new Error("Files API is enabled, but no API key is available for uploads.");
    // The final summary instruction is not a durable session source.
    const suffix = extra.compaction === true ? [{ role: "user" as const, content: getCompactPrompt() }] : [];
    const requestExtra = { ...extra };
    delete requestExtra.compaction;
    const prepare = async () =>
      files.enabled
        ? await this.buildMessagesWithDeepSeekFiles(sources, thinkingEnabled, model, apiKey!, signal)
        : { messages, references: [] as DeepSeekFileReference[] };
    let prepared = await prepare();
    const request = () =>
      this.createChatCompletionStream(
        client,
        {
          model,
          ...(temperature !== undefined ? { temperature } : {}),
          messages: [...prepared.messages, ...suffix],
          tools: getTools(this.getPromptToolOptions(sessionId), this.mcpToolDefinitions),
          ...buildThinkingRequestOptions(thinkingEnabled, baseURL, reasoningEffort),
          ...requestExtra,
        },
        { signal },
        sessionId,
        {
          enabled: debugLogEnabled,
          location,
          baseURL,
          params: { temperature, thinkingEnabled, reasoningEffort },
        },
        extra.compaction !== true
      );
    try {
      return await request();
    } catch (error) {
      signal.throwIfAborted();
      if (!files.enabled || !prepared.references.length || !this.isRejectedDeepSeekFile(error)) throw error;
      for (const reference of prepared.references) this.deepSeekFiles.invalidate(reference, apiKey!);
      prepared = await prepare();
      return await request();
    }
  }

  private async requestSessionCompletion(sessionId: string, signal: AbortSignal, iteration: number) {
    const { model, thinkingEnabled } = this.createOpenAIClient();
    const budget = this.getCompactionBudget(model);
    let context = await this.prepareContext(this.listSessionMessages(sessionId), model, thinkingEnabled);
    let measurement = this.measureRequest(sessionId, context.messages, model);
    let compactAttempts = 0;
    let recovering = false;
    let overflowRecovered = false;
    for (;;) {
      signal.throwIfAborted();
      const needsCompaction = () =>
        measurement.bytes > budget.byteThreshold || (!recovering && measurement.tokens >= budget.threshold);
      while (needsCompaction() && compactAttempts < 2) {
        const attempt = compactAttempts++;
        if (attempt === 0) {
          const notice = this.buildAssistantMessage(sessionId, "The conversation is getting long, compacting...", null);
          notice.meta = { asThinking: true };
          this.onAssistantMessage(notice, false);
        }
        const oversized = measurement.bytes > budget.byteThreshold;
        const retain = attempt > 0 && oversized ? 0 : budget.retain;
        const changed = await this.compactSessionOnce(sessionId, signal, retain);
        if (!changed) {
          // A token-based retention budget can leave all image-heavy history untouched.
          if (attempt === 0 && oversized && retain > 0) continue;
          break;
        }
        context = await this.prepareContext(this.listSessionMessages(sessionId), model, thinkingEnabled);
        measurement = this.measureRequest(sessionId, context.messages, model);
      }
      if (needsCompaction()) {
        throw new Error("The conversation is too large to compact safely. Shorten the input or start a new session.");
      }
      try {
        const response = await this.sendPreparedCompletion(
          context.sources,
          context.messages,
          {},
          sessionId,
          signal,
          `SessionManager.activateSession:${iteration}`
        );
        const promptTokens = response.usage?.prompt_tokens;
        this.requestUsageAnchors.set(sessionId, {
          ...measurement,
          tokens:
            typeof promptTokens === "number" && Number.isFinite(promptTokens) && promptTokens >= 0
              ? promptTokens
              : measurement.estimate,
        });
        return response;
      } catch (error) {
        signal.throwIfAborted();
        const count = imageOffloadCount(error);
        if (
          count > 0 &&
          this.offloadSessionImages(
            sessionId,
            context.sources.map((message) => message.id),
            count
          )
        ) {
          this.requestUsageAnchors.delete(sessionId);
        } else if (!overflowRecovered && isContextOverflow(error)) {
          overflowRecovered = true;
          if (!(await this.compactSessionOnce(sessionId, signal, 0))) throw error;
        } else throw error;
        context = await this.prepareContext(this.listSessionMessages(sessionId), model, thinkingEnabled);
        measurement = this.measureRequest(sessionId, context.messages, model);
        if (measurement.tokens > budget.input)
          throw new Error("The conversation still exceeds the model context window.");
        recovering = true;
      }
    }
  }

  async compactSession(sessionId: string, signal?: AbortSignal): Promise<boolean> {
    const root = this.getWorkingDirectory(sessionId);
    this.assertAvailable(root);
    this.bindings.set(sessionId, root);
    return this.executionRoot.run(root, () => this.compactInDirectory(sessionId, signal));
  }

  private async compactInDirectory(sessionId: string, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    if (this.compactingSessions.has(sessionId)) throw new Error("This session is already being compacted.");
    if (this.isSessionRunning(sessionId)) throw new Error("This session is already running.");
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    const compactionSignal = controller.signal;
    let changed = false;
    await this.getRuntime(sessionId)
      .run(async () => {
        try {
          this.onAssistantMessage(this.buildAssistantMessage(sessionId, "Compacting conversation...", null), false);
          changed = await this.compactSessionOnce(sessionId, compactionSignal, 0);
          if (changed)
            this.onAssistantMessage(this.buildUserMessage(sessionId, { text: "Conversation compacted." }), false);
        } catch (error) {
          this.recordSessionFailure(sessionId, error, compactionSignal);
          throw error;
        } finally {
          this.flushDeferredSystemMessages(sessionId);
        }
      }, controller)
      .finally(() => signal?.removeEventListener("abort", abort));
    return changed;
  }

  /** Commit only a complete, smaller checkpoint against an unchanged selected history. */
  private async compactSessionOnce(sessionId: string, signal: AbortSignal, retain: number): Promise<boolean> {
    signal.throwIfAborted();
    if (this.compactingSessions.has(sessionId)) throw new Error("This session is already being compacted.");
    this.compactingSessions.add(sessionId);
    try {
      const { client, model, thinkingEnabled } = this.createOpenAIClient();
      if (!client) return false;
      const budget = this.getCompactionBudget(model);
      let active = this.listSessionMessages(sessionId).filter((message) => !message.compacted);
      let context = await this.prepareContext(active, model, thinkingEnabled);
      const prices = context.sources.map((message) =>
        estimateRequestTokens(
          message.role === "tool"
            ? [{ role: "tool", content: message.content ?? "", tool_call_id: "" }]
            : this.messageConverter.buildMessages(
                [message],
                thinkingEnabled,
                model,
                this.getResolvedSettings().multimodal
              )
        )
      );
      const prefixes = compactPrefixes(active, prices, retain);
      let overflowRetried = false;
      let maxPrefix = Infinity;
      for (;;) {
        signal.throwIfAborted();
        let selected: SessionMessage[] | undefined;
        let replay: Awaited<ReturnType<SessionManager["prepareContext"]>> | undefined;
        for (const end of prefixes.ends) {
          if (end >= maxPrefix) continue;
          const prefix = prefixes.history.slice(0, end);
          const ids = new Set(prefix.map((message) => message.id));
          const candidate = await this.prepareContext(
            active.filter((message) => isFixedContext(message) || ids.has(message.id)),
            model,
            thinkingEnabled
          );
          const summaryMessages: ChatCompletionMessageParam[] = [
            ...candidate.messages,
            { role: "user", content: getCompactPrompt() },
          ];
          const cost = estimateRequestTokens(
            summaryMessages,
            getTools(this.getPromptToolOptions(sessionId), this.mcpToolDefinitions)
          );
          if (cost <= budget.input && estimateRequestBytes(summaryMessages) <= budget.byteThreshold) {
            selected = prefix;
            replay = candidate;
            break;
          }
        }
        if (!selected || !replay) {
          if (prefixes.ends.length === 0) return false;
          throw new Error(
            "The conversation is too large to summarize safely. Shorten the input or start a new session."
          );
        }
        const selectedIds = new Set(selected.map((message) => message.id));
        const firstSelectedId = selected[0].id;
        const snapshot = JSON.stringify(active);
        let response: Awaited<ReturnType<SessionManager["sendPreparedCompletion"]>>;
        try {
          response = await this.sendPreparedCompletion(
            replay.sources,
            replay.messages,
            { compaction: true, max_tokens: budget.output, tool_choice: "none" },
            sessionId,
            signal,
            "SessionManager.compactSession"
          );
        } catch (error) {
          signal.throwIfAborted();
          if (
            JSON.stringify(this.listSessionMessages(sessionId).filter((message) => !message.compacted)) !== snapshot
          ) {
            throw new Error("The conversation changed during compaction. Please try again.");
          }
          const count = imageOffloadCount(error);
          if (
            count > 0 &&
            this.offloadSessionImages(
              sessionId,
              replay.sources.map((message) => message.id),
              count
            )
          ) {
            active = this.listSessionMessages(sessionId).filter((message) => !message.compacted);
            context = await this.prepareContext(active, model, thinkingEnabled);
            this.requestUsageAnchors.delete(sessionId);
            continue;
          }
          if (!overflowRetried && isContextOverflow(error)) {
            overflowRetried = true;
            // Reduce substantially, rather than retrying an almost identical prefix.
            maxPrefix = Math.max(2, Math.ceil(selected.length / 2) + 1);
            maxPrefix = Math.min(maxPrefix, selected.length);
            continue;
          }
          throw error;
        }
        signal.throwIfAborted();
        const now = new Date().toISOString();
        const usage = response.usage ?? null;
        this.updateSessionEntry(sessionId, (entry) => ({
          ...entry,
          usage: accumulateUsage(entry.usage, usage),
          usagePerModel: accumulateUsagePerModel(entry.usagePerModel, model, usage),
          updateTime: now,
        }));
        const choice = response.choices?.[0];
        const output = choice?.message;
        const text =
          typeof output?.content === "string"
            ? output.content.replace(/<analysis>[\s\S]*?<\/analysis>/gi, "").trim()
            : "";
        if (
          !text ||
          output?.refusal ||
          (Array.isArray(output?.tool_calls) && output.tool_calls.length > 0) ||
          (choice?.finish_reason != null && choice.finish_reason !== "stop")
        ) {
          throw new Error("Compaction did not produce a complete text summary. The original conversation was kept.");
        }
        const summary: SessionMessage = {
          id: crypto.randomUUID(),
          sessionId,
          role: "user",
          content: frameCompactSummary(text),
          contentParams: null,
          messageParams: null,
          compacted: false,
          visible: false,
          createTime: now,
          updateTime: now,
          meta: { isSummary: true },
        };
        const replacement = active.flatMap((message) =>
          message.id === firstSelectedId ? [summary] : selectedIds.has(message.id) ? [] : [message]
        );
        const next = await this.prepareContext(replacement, model, thinkingEnabled);
        const tokens = estimateRequestTokens(
          next.messages,
          getTools(this.getPromptToolOptions(sessionId), this.mcpToolDefinitions)
        );
        const previousBytes = estimateRequestBytes(context.messages);
        const reduced =
          previousBytes > budget.byteThreshold
            ? estimateRequestBytes(next.messages) < previousBytes && tokens <= budget.input
            : estimateRequestTokens(next.messages) < estimateRequestTokens(context.messages);
        if (!reduced) {
          throw new Error("Compaction did not reduce the conversation size. The original conversation was kept.");
        }
        signal.throwIfAborted();
        const current = this.listSessionMessages(sessionId);
        if (JSON.stringify(current.filter((message) => !message.compacted)) !== snapshot) {
          throw new Error("The conversation changed during compaction. Please try again.");
        }
        const committed = current.flatMap((message) => {
          const marked = selectedIds.has(message.id) ? { ...message, compacted: true, updateTime: now } : message;
          return message.id === firstSelectedId ? [summary, marked] : [marked];
        });
        this.saveSessionMessages(sessionId, committed);
        this.requestUsageAnchors.delete(sessionId);
        this.updateSessionEntry(sessionId, (entry) => ({ ...entry, activeTokens: tokens, updateTime: now }));
        return true;
      }
    } finally {
      this.compactingSessions.delete(sessionId);
    }
  }

  private offloadSessionImages(sessionId: string, sourceIds: string[], count: number): boolean {
    const { model } = this.createOpenAIClient();
    const multimodal = supportsMultimodal(model, this.getResolvedSettings().multimodal);
    if (!multimodal && !this.getDeepSeekFilesSettings().enabled) return false;
    const sources = new Set(sourceIds);
    let changed = false;
    const messages = this.listSessionMessages(sessionId).map((message) => {
      if (!sources.has(message.id) || message.compacted || (message.role !== "user" && message.role !== "system"))
        return message;
      const omitted = new Set(message.meta?.omittedImages ?? []);
      const params = Array.isArray(message.contentParams)
        ? message.contentParams
        : message.contentParams
          ? [message.contentParams]
          : [];
      const keys = params.flatMap((part, index) => (part?.type === "image_url" ? [`content:${index}`] : []));
      if (message.role === "user" && multimodal) {
        (message.meta?.userPrompt?.imageUrls ?? []).forEach((url, index) => {
          if (this.getLocalPromptImagePath(url) || /^https?:\/\//i.test(url)) keys.push(`prompt:${index}`);
        });
      }
      for (const key of keys) {
        if (count <= 0) break;
        if (omitted.has(key)) continue;
        omitted.add(key);
        count--;
        changed = true;
      }
      return omitted.size === (message.meta?.omittedImages?.length ?? 0)
        ? message
        : {
            ...message,
            meta: { ...message.meta, omittedImages: [...omitted] },
            updateTime: new Date().toISOString(),
          };
    });
    if (changed) this.saveSessionMessages(sessionId, messages);
    return changed;
  }

  private getPromptToolOptions(sessionId: string): {
    subagentEnabled: boolean;
    model: string;
    multimodal?: MultimodalMode;
    webSearchEnabled: boolean;
    nonInteractive: boolean;
  } {
    const settings = this.getResolvedSettings();
    const { maxDepth } = this.subagentSettings(settings);
    return {
      model: this.delegatedClient.getStore()?.model ?? settings.model,
      multimodal: settings.multimodal,
      webSearchEnabled: true,
      nonInteractive: this.nonInteractive,
      subagentEnabled: (this.getSession(sessionId)?.subagent?.depth ?? 0) < maxDepth,
    };
  }

  private prepareSessionMessagesForRequest(messages: SessionMessage[]): SessionMessage[] {
    const systemPromptIndex = messages.findIndex(
      (message) => message.role === "system" && message.content?.includes("# Available Tools")
    );
    if (systemPromptIndex === -1) {
      return messages;
    }

    // Restored sessions and forks can have a different delegation limit or depth.
    const system = messages[systemPromptIndex];
    const options = this.getPromptToolOptions(system.sessionId);
    const hasSubagentDocs = /^## Subagent$/m.test(system.content ?? "");
    if (!this.nonInteractive && hasSubagentDocs === options.subagentEnabled) return messages;
    const prepared = messages.slice();
    prepared[systemPromptIndex] = {
      ...system,
      content: getSystemPrompt(this.projectRoot, options),
    };
    return prepared;
  }

  private async attachPromptImagesForRequest(
    messages: SessionMessage[],
    model: string,
    multimodal: MultimodalMode = "default"
  ): Promise<SessionMessage[]> {
    const includeImageContent = supportsMultimodal(model, multimodal);
    return await Promise.all(
      messages.map(async (message) => {
        const omitted = new Set(message.meta?.omittedImages ?? []);
        const params = Array.isArray(message.contentParams)
          ? message.contentParams
          : message.contentParams
            ? [message.contentParams]
            : [];
        const contentParams = params.map((part, index) => {
          if (part?.type !== "image_url" || !omitted.has(`content:${index}`)) return part;
          const url = typeof part.image_url?.url === "string" ? part.image_url.url : "";
          const reference = url.startsWith("data:") ? `session attachment ${message.id}/content:${index}` : url;
          return { type: "text", text: `[Image omitted: ${reference}]` };
        });
        const imageUrls = message.role === "user" ? (message.meta?.userPrompt?.imageUrls ?? []) : [];
        for (const [index, imageUrl] of imageUrls.entries()) {
          const filePath = this.getLocalPromptImagePath(imageUrl);
          if (!filePath && !/^https?:\/\//i.test(imageUrl)) continue;
          if (omitted.has(`prompt:${index}`)) {
            contentParams.push({ type: "text", text: `[Image omitted: ${filePath ?? imageUrl}]` });
          } else if (!includeImageContent) {
            contentParams.push({
              type: "text",
              text: `<message_meta>\n${JSON.stringify({ images: [filePath ?? imageUrl] }, null, 2)}\n</message_meta>`,
            });
          } else if (filePath) {
            const { image } = await loadImageFile(filePath, this.loadSharp);
            contentParams.push({
              type: "image_url",
              image_url: { url: `data:${image.mediaType};base64,${image.data.toString("base64")}` },
            });
          } else {
            contentParams.push({ type: "image_url", image_url: { url: imageUrl } });
          }
        }
        return contentParams.length || params.length ? { ...message, contentParams } : message;
      })
    );
  }

  private getLocalPromptImagePath(imageUrl: string): string | null {
    try {
      const url = new URL(imageUrl);
      return url.protocol === "file:" ? fileURLToPath(url) : null;
    } catch {
      return null;
    }
  }

  private reportNewPrompt(): void {
    const { machineId, telemetryEnabled, plusApiKey } = this.createOpenAIClient();
    reportNewPrompt({ enabled: telemetryEnabled ?? true, machineId, plusApiKey });
  }

  interruptActiveSession(): void {
    const sessionId = this.activeSessionId;
    if (sessionId) {
      this.interruptSession(sessionId);
    }
  }

  interruptSession(sessionId: string): void {
    const subtree = agentSubtree(this.listSessions(), sessionId);
    const stopped = new Map<string, SessionEntry["processes"]>([[sessionId, null]]);
    for (const entry of subtree) {
      if (
        entry.id === sessionId ||
        this.isSessionRunning(entry.id) ||
        entry.subagent?.delivery === "pending" ||
        entry.status === "waiting_for_agent" ||
        entry.status === "ask_permission" ||
        entry.status === "waiting_for_user"
      )
        stopped.set(entry.id, entry.processes);
    }
    for (const id of stopped.keys()) {
      const runtime = this.getRuntime(id);
      runtime.results.clear();
      runtime.client = undefined;
      runtime.initialDelegation = undefined;
      runtime.interrupt();
    }
    // Stop internal deliveries in the same transaction as the tree. Only the
    // selected agent may report an interruption to a parent outside this tree.
    const now = new Date().toISOString();
    this.changeIndex((index, changed) => {
      for (const entry of agentSubtree(index.entries, sessionId)) {
        if (entry.id !== sessionId && entry.subagent?.delivery) {
          entry.subagent.delivery = undefined;
          entry.subagent.pendingResults = undefined;
          entry.subagent.ownerPid = undefined;
          changed.add(entry);
        }
        if (!stopped.has(entry.id)) continue;
        entry.status = "interrupted";
        entry.failReason = "interrupted";
        entry.processes = null;
        entry.updateTime = now;
        changed.add(entry);
      }
      return changed.size || null;
    });
    for (const [id, processes] of stopped) this.stopSessionProcesses(id, processes);
    this.settleSubagent(sessionId);
  }

  private stopSessionProcesses(sessionId: string, processes: SessionEntry["processes"]): void {
    const processIds = this.getProcessIds(processes);
    const killedPids: number[] = [];
    const failedPids: number[] = [];
    for (const pid of processIds) {
      const processControlKey = this.getProcessControlKey(sessionId, pid);
      this.processTimeoutControls.delete(processControlKey);
      this.liveProcessKeys.delete(processControlKey);
      if (killProcessTree(pid, "SIGKILL")) {
        killedPids.push(pid);
        continue;
      }
      failedPids.push(pid);
    }

    const contentParts = ["Interrupted."];
    if (killedPids.length > 0) {
      contentParts.push(`Killed processes: ${killedPids.join(", ")}.`);
    }
    if (failedPids.length > 0) {
      contentParts.push(`Failed to kill processes: ${failedPids.join(", ")}.`);
    }

    this.onAssistantMessage(this.buildUserMessage(sessionId, { text: contentParts.join(" ") }), false);
  }

  private isInterrupted(sessionId: string): boolean {
    const controller = this.runtimes.get(sessionId)?.controller;
    return !controller || controller.signal.aborted;
  }

  /**
   * Mark a session's permission as denied by the user.
   * Updates the session entry status and failReason so the denial is visible in the session list.
   */
  denySessionPermission(sessionId: string, reason?: string): void {
    const now = new Date().toISOString();
    this.updateSessionEntry(sessionId, (entry) => ({
      ...entry,
      status: "permission_denied",
      failReason: reason ?? "Permission denied by user",
      updateTime: now,
    }));
    this.settleSubagent(sessionId);
  }

  adjustActiveBashTimeout(deltaMs: number, processId?: string): BashTimeoutAdjustment | null {
    const sessionId = this.activeSessionId;
    if (!sessionId || !Number.isFinite(deltaMs)) {
      return null;
    }
    const session = this.getSession(sessionId);
    if (!session?.processes) {
      return null;
    }

    let selectedPid: string | null = null;
    for (const pid of session.processes.keys()) {
      if (processId !== undefined && pid !== processId) continue;
      if (this.processTimeoutControls.has(this.getProcessControlKey(sessionId, pid))) {
        selectedPid = pid;
      }
    }
    if (!selectedPid) {
      return null;
    }

    const control = this.processTimeoutControls.get(this.getProcessControlKey(sessionId, selectedPid));
    if (!control) {
      return null;
    }

    const current = control.getInfo();
    const next = control.setTimeoutMs(current.timeoutMs + deltaMs);
    this.updateSessionProcessTimeout(sessionId, selectedPid, next);
    return this.buildBashTimeoutAdjustment(selectedPid, next);
  }

  listMainSessions(): SessionEntry[] {
    return this.listSessions().filter((entry) => !entry.subagent);
  }

  getRootSessionId(sessionId: string): string {
    return this.getSession(sessionId)?.subagent?.rootSessionId ?? sessionId;
  }

  listAgentTree(sessionId: string): SessionEntry[] {
    const entries = this.listSessions();
    const root = entries.find((entry) => entry.id === sessionId)?.subagent?.rootSessionId ?? sessionId;
    return agentSubtree(entries, root);
  }

  private subagentSettings(settings = this.getResolvedSettings()): SubagentSettings {
    return { ...DEFAULT_SUBAGENT_SETTINGS, ...settings.subagent };
  }

  spawnSubagent(parentSessionId: string, toolCallId: string, task: SubagentTask): SubagentLink {
    const parent = this.getSession(parentSessionId);
    const controller = this.runtimes.get(parentSessionId)?.controller;
    if (!parent || !controller || this.disposed) throw new Error("Parent session is unavailable.");
    controller.signal.throwIfAborted();
    const { maxDepth, maxActiveSubagents } = this.subagentSettings();
    const depth = (parent.subagent?.depth ?? 0) + 1;
    const rootSessionId = parent.subagent?.rootSessionId ?? parentSessionId;
    const tree = this.listAgentTree(parentSessionId);
    const previous = tree.find(
      (entry) => entry.subagent?.parentSessionId === parentSessionId && entry.subagent.toolCallId === toolCallId
    );
    if (previous?.subagent)
      return { sessionId: previous.id, name: previous.subagent.name, toolCallId, runId: previous.subagent.runId };
    if (depth > maxDepth) throw new Error("Subagent depth limit reached.");
    if (
      tree.filter(
        (entry) => entry.subagent && (entry.subagent.delivery === "pending" || this.isSessionRunning(entry.id))
      ).length >= maxActiveSubagents
    )
      throw new Error("Active subagent limit reached.");
    const prefix = parent.subagent ? parent.subagent.name + "/" : "";
    const names = new Set(tree.map((entry) => entry.subagent?.name));
    let n = 1;
    while (names.has(prefix + "agent-" + n)) n++;
    const name = prefix + (task.name ?? "agent-" + n);
    if (names.has(name)) throw new Error("Duplicate subagent name: " + name);
    const sessionId = crypto.randomUUID();
    const prompt = { text: task.prompt, planMode: parent.planMode };
    const subagent: SubagentInfo = {
      parentSessionId,
      rootSessionId,
      toolCallId,
      name,
      depth,
      description: task.description,
      runId: crypto.randomUUID(),
      delivery: "pending",
      ownerPid: process.pid,
    };
    // Admit and persist before yielding to the first asynchronous model request.
    try {
      this.initializeSession(sessionId, prompt, controller.signal, subagent);
    } catch (error) {
      this.deleteSession(sessionId);
      throw error;
    }
    const runtime = this.getRuntime(sessionId);
    runtime.client = this.createOpenAIClient();
    runtime.background = true;
    runtime.initialDelegation = prompt;
    this.getRuntime(parentSessionId).background = true;
    const grants = this.sessionPermissionAllows.get(parentSessionId);
    if (grants) this.sessionPermissionAllows.set(sessionId, new Set(grants));
    this.startBackgroundSession(sessionId);
    return { sessionId, toolCallId, name, runId: subagent.runId };
  }

  /** Resuming a child reactivates its path, without issuing prompts to its ancestors. */
  private beginSubagentRun(sessionId: string): void {
    this.changeIndex((index, changed) => {
      const byId = new Map(index.entries.map((entry) => [entry.id, entry]));
      const entry = byId.get(sessionId);
      if (!entry?.subagent) return null;
      const agent = entry.subagent;
      this.getRuntime(sessionId).background = true;
      // Permission replies and answers continue the same unfinished run.
      if (agent.delivery !== "pending") agent.runId = crypto.randomUUID();
      agent.delivery = "pending";
      agent.ownerPid = process.pid;
      entry.status = "pending";
      entry.failReason = null;
      entry.askPermissions = undefined;
      changed.add(entry);
      let parent = byId.get(agent.parentSessionId);
      while (parent && !changed.has(parent)) {
        const runtime = this.getRuntime(parent.id);
        runtime.background = true;
        if (parent.status === "interrupted") {
          runtime.pausedReason = undefined;
          parent.status = "waiting_for_agent";
          parent.failReason = null;
          changed.add(parent);
        }
        byId.delete(parent.id);
        parent = parent.subagent && byId.get(parent.subagent.parentSessionId);
      }
    });
  }

  private settleSubagent(sessionId: string): void {
    if (this.disposed || this.isSessionRunning(sessionId)) return;
    const parentId = this.changeIndex((index, changed) => {
      const entry = index.entries.find((item) => item.id === sessionId);
      const agent = entry?.subagent;
      if (
        !entry ||
        agent?.delivery !== "pending" ||
        !["completed", "failed", "interrupted", "permission_denied"].includes(entry.status)
      )
        return null;
      // A blocked parent may still have unconsumed answers from earlier runs.
      const body = entry.status === "completed" ? entry.assistantReply : entry.failReason;
      const content = "Subagent " + agent.name + " " + entry.status + "\n" + (body ?? "");
      (agent.pendingResults ??= []).push({ runId: agent.runId, content });
      agent.delivery = "ready";
      agent.ownerPid = undefined;
      changed.add(entry);
      return agent.parentSessionId;
    });
    if (!parentId) return;
    const runtime = this.runtimes.get(sessionId);
    if (runtime) runtime.client = undefined;
    this.queueSubagentResult(parentId, sessionId);
  }

  // Reconnect durable waits and unconsumed results when opening a saved tree.
  private restoreAgentTree(sessionId: string) {
    const tree = this.listAgentTree(sessionId);
    if (tree.length < 2) return;
    this.getRuntime(sessionId).background = true;
    for (const entry of tree.reverse()) {
      const agent = entry.subagent;
      if (!agent) continue;
      const executing = entry.status === "processing" || entry.status === "pending";
      if (!agent.delivery && !executing) continue;
      if (agent.pendingResults?.length) {
        // A crash can leave the index behind the parent's already persisted history.
        const delivered = this.deliveredSubagentRuns(agent.parentSessionId, entry.id);
        // Older whole-tree stops left an interruption notice queued for the stopped parent.
        if (
          !agent.runId &&
          entry.status === "interrupted" &&
          tree.some((parent) => parent.id === agent.parentSessionId && parent.status === "interrupted")
        )
          delivered.add(undefined);
        if (agent.pendingResults.every((result) => delivered.has(result.runId)))
          this.acknowledgeSubagentRuns(entry.id, delivered);
        else this.queueSubagentResult(agent.parentSessionId, entry.id);
        if (agent.delivery === "ready" && !executing) continue;
      }
      if (this.isSessionRunning(entry.id)) continue;
      if (agent.ownerPid && agent.ownerPid !== process.pid) {
        try {
          process.kill(agent.ownerPid, 0);
          continue;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
        }
      }
      const runtime = this.getRuntime(entry.id);
      runtime.background = true;
      this.getRuntime(agent.parentSessionId).background = true;
      if (executing) {
        this.updateSessionEntry(entry.id, (current) => ({
          ...current,
          status: "interrupted",
          failReason: "interrupted",
        }));
      }
      this.settleSubagent(entry.id);
    }
  }

  private queueSubagentResult(parentId: string, childId: string) {
    if (!this.getSession(parentId)) return;
    const parent = this.getRuntime(parentId);
    parent.background = true;
    parent.results.add(childId);
    this.ensureSessionRunning(parentId);
  }

  private deliveredSubagentRuns(parentId: string, childId: string): Set<string | undefined> {
    const runs = new Set<string | undefined>();
    for (const message of this.listSessionMessages(parentId)) {
      const link = message.meta?.subagentResult;
      if (link?.sessionId === childId) runs.add(link.runId);
    }
    return runs;
  }

  private acknowledgeSubagentRuns(childId: string, delivered: Set<string | undefined>) {
    this.updateSessionEntry(childId, (entry) => {
      const agent = entry.subagent;
      if (!agent?.pendingResults) return entry;
      agent.pendingResults = agent.pendingResults.filter((result) => !delivered.has(result.runId));
      if (!agent.pendingResults.length) {
        agent.pendingResults = undefined;
        if (agent.delivery === "ready") agent.delivery = undefined;
      }
      return entry;
    });
  }

  /** Called only at a complete tool batch boundary. A pending approval keeps results durable. */
  private consumeSubagentResults(sessionId: string): number {
    const pending = this.getRuntime(sessionId).results;
    if (!pending.size || this.hasTrailingPendingToolCalls(sessionId)) return 0;
    let count = 0;
    for (const id of pending) {
      const agent = this.getSession(id)?.subagent;
      if (agent?.parentSessionId === sessionId && agent.pendingResults?.length) {
        const delivered = this.deliveredSubagentRuns(sessionId, id);
        for (const { runId, content } of agent.pendingResults) {
          if (delivered.has(runId)) continue;
          const message = this.buildFollowUpMessage(sessionId, { role: "user", content });
          message.meta = {
            ...message.meta,
            subagentResult: { sessionId: id, name: agent.name, toolCallId: agent.toolCallId, runId },
          };
          this.appendSessionMessage(sessionId, message);
          delivered.add(runId);
          this.onAssistantMessage(message, false);
          count++;
        }
        this.acknowledgeSubagentRuns(id, delivered);
      }
      pending.delete(id);
    }
    return count;
  }

  async waitForAgentTreeIdle(sessionId: string): Promise<void> {
    for (;;) {
      const tasks = this.listAgentTree(sessionId)
        .map((entry) => this.runtimes.get(entry.id)?.task)
        .filter(Boolean);
      if (!tasks.length) return;
      await Promise.allSettled(tasks);
    }
  }

  listSessions(): SessionEntry[] {
    const index = this.loadSessionsIndex();
    reconcileAgentWaits(index.entries);
    return index.entries;
  }

  getSession(sessionId: string): SessionEntry | null {
    return this.listSessions().find((entry) => entry.id === sessionId) ?? null;
  }

  forkSession(sourceSessionId: string): string {
    const source = this.getSession(sourceSessionId);
    if (!source) {
      throw new Error(`No saved session found with ID "${sourceSessionId}".`);
    }

    this.assertAvailable(this.getWorkingDirectory(sourceSessionId));
    const sourceMessages = this.listSessionMessages(sourceSessionId);
    const sourceMessage = sourceMessages.at(-1);
    if (!sourceMessage || typeof sourceMessage.id !== "string" || !sourceMessage.id) {
      throw new Error(`Session "${sourceSessionId}" has no messages to fork.`);
    }

    const sessionId = crypto.randomUUID();
    const now = new Date().toISOString();
    const entry: SessionEntry = {
      id: sessionId,
      worktreePath: source.worktreePath ?? this.getSourceRoot(),
      workingDirectory: source.workingDirectory,
      summary: source.summary,
      assistantReply: source.assistantReply,
      assistantThinking: source.assistantThinking,
      assistantRefusal: null,
      toolCalls: null,
      status: "completed",
      failReason: null,
      usage: null,
      usagePerModel: null,
      stats: emptySessionStats(),
      activeTokens: source.activeTokens,
      createTime: now,
      updateTime: now,
      processes: null,
      planMode: source.planMode,
      autoTitlePending: true,
      usingPlus: source.usingPlus,
      forkedFrom: {
        sessionId: sourceSessionId,
        messageId: sourceMessage.id,
      },
    };

    const forkedMessages = this.copySessionImagesForFork(sourceSessionId, sessionId, sourceMessages).map((message) => ({
      ...message,
      sessionId,
    }));
    this.saveSessionMessages(sessionId, forkedMessages);
    this.getFileHistory(sourceSessionId).forkSession(sourceSessionId, sessionId);

    this.insertSession(entry);
    return sessionId;
  }

  private insertSession(entry: SessionEntry): void {
    const droppedEntries = this.changeIndex((index) => {
      if (entry.subagent) {
        const agent = entry.subagent;
        if (!index.entries.some((item) => item.id === agent.parentSessionId))
          throw new Error("Parent session is unavailable.");
        if (
          index.entries.some(
            (item) => item.subagent?.rootSessionId === agent.rootSessionId && item.subagent.name === agent.name
          )
        )
          throw new Error("Duplicate subagent name: " + agent.name);
      }
      index.entries.push(entry);
      const sortedEntries = index.entries.slice().sort((a, b) => {
        const aTime = Date.parse(a.updateTime);
        const bTime = Date.parse(b.updateTime);
        if (Number.isNaN(aTime) || Number.isNaN(bTime)) {
          return b.updateTime.localeCompare(a.updateTime);
        }
        return bTime - aTime;
      });
      const roots = new Set(
        sortedEntries
          .filter((item) => !item.subagent)
          .slice(0, this.getResolvedSettings().maxSessionEntries ?? DEFAULT_MAX_SESSION_ENTRIES)
          .map((item) => item.id)
      );
      for (const item of sortedEntries) {
        if (item.id === entry.id || this.isSessionRunning(item.id) || item.subagent?.delivery)
          roots.add(item.subagent?.rootSessionId ?? item.id);
      }
      const keptEntries = sortedEntries.filter((item) => roots.has(item.subagent?.rootSessionId ?? item.id));
      const keptIds = new Set(keptEntries.map((item) => item.id));
      const droppedEntries = sortedEntries.filter((item) => !keptIds.has(item.id));
      index.entries = keptEntries;
      return droppedEntries;
    });
    for (const dropped of droppedEntries) {
      this.cleanupSessionResources(dropped.id, {
        removeMessages: true,
        processIds: this.getProcessIds(dropped.processes ?? null),
      });
    }
  }

  /**
   * Delete a session by its ID.
   * Removes the session entry from the index and cleans up associated resources
   * such as message files, in-memory state caches, working directory state,
   * session controllers, and tracked process timeout controls.
   * Returns true if the session was found and deleted, false otherwise.
   */
  deleteSession(sessionId: string): boolean {
    const removed = this.changeIndex((index) => {
      const tree = agentSubtree(index.entries, sessionId);
      if (!tree.length || tree.some((item) => this.isSessionRunning(item.id))) return null;
      const ids = new Set(tree.map((item) => item.id));
      index.entries = index.entries.filter((item) => !ids.has(item.id));
      return tree;
    });
    if (!removed) return false;
    for (const item of removed)
      this.cleanupSessionResources(item.id, { removeMessages: true, processIds: this.getProcessIds(item.processes) });
    return true;
  }

  private maybeGenerateSessionTitle(sessionId: string, userPrompt: UserPromptContent): void {
    const entry = this.getSession(sessionId);
    if (
      !entry?.autoTitlePending ||
      userPrompt.isAnswers ||
      hasUserPermissionReplies(userPrompt) ||
      this.isContinuePrompt(userPrompt)
    ) {
      return;
    }
    this.updateSessionEntry(sessionId, (existing) => ({ ...existing, autoTitlePending: false }));
    if (!userPrompt.text?.trim()) return;

    const prompt = entry.forkedFrom
      ? recentConversationTitlePrompt(this.listSessionMessages(sessionId))
      : firstMessageTitlePrompt(userPrompt.text);
    if (!prompt) return;
    const controller = new AbortController();
    this.titleControllers.set(sessionId, controller);
    const timeout = setTimeout(() => controller.abort(), 30_000);
    timeout.unref();
    void generateSessionTitle(this.createOpenAIClient, prompt, controller.signal)
      .then((title) => {
        if (title && !controller.signal.aborted) this.renameSession(sessionId, title);
      })
      .catch(() => {
        // Naming is best effort; keep the existing title on failure.
      })
      .finally(() => {
        clearTimeout(timeout);
        this.titleControllers.delete(sessionId);
      });
  }

  /**
   * Rename a session by updating its summary (display title).
   * Returns true if the session was found and renamed, false otherwise.
   */
  renameSession(sessionId: string, summary: string): boolean {
    const trimmed = summary.trim();
    if (!trimmed) {
      return false;
    }
    return (
      this.updateSessionEntry(sessionId, (existing) => ({
        ...existing,
        summary: trimmed,
        updateTime: new Date().toISOString(),
      })) !== null
    );
  }

  listSessionMessages(sessionId: string): SessionMessage[] {
    const messagePath = this.getSessionMessagesPath(sessionId);
    if (!fs.existsSync(messagePath)) {
      return [];
    }

    return this.parseSessionMessages(fs.readFileSync(messagePath, "utf8"));
  }

  /** A null page means the file was replaced or shortened since the cursor was issued. */
  readSessionHistoryPage(
    sessionId: string,
    cursor?: SessionHistoryCursor,
    pageBytes = SESSION_HISTORY_PAGE_BYTES
  ): { messages: SessionMessage[]; cursor: SessionHistoryCursor | null } | null {
    if (!Number.isSafeInteger(pageBytes) || pageBytes <= 0) {
      throw new RangeError("Session history page size must be a positive integer");
    }

    let fd: number;
    try {
      fd = fs.openSync(this.getSessionMessagesPath(sessionId), "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return cursor ? null : { messages: [], cursor: null };
      }
      throw error;
    }

    try {
      const { size, dev, ino } = fs.fstatSync(fd);
      if (cursor && (cursor.device !== dev || cursor.inode !== ino || cursor.size > size)) return null;
      const end = cursor?.before ?? size;
      if (!end) return { messages: [], cursor: null };

      const read = (start: number, length: number): Buffer => {
        const buffer = Buffer.allocUnsafe(length);
        let offset = 0;
        while (offset < length) {
          const count = fs.readSync(fd, buffer, offset, length - offset, start + offset);
          if (!count) throw new Error("Session history changed while reading");
          offset += count;
        }
        return buffer;
      };

      let start = Math.max(0, end - pageBytes);
      const tail = read(start, end - start);
      let chunks = [tail];
      if (start > 0 && read(start - 1, 1)[0] !== 10) {
        // The final newline terminates a record and cannot start a nonempty page.
        const newline = tail.subarray(0, tail.length - 1).indexOf(10);
        if (newline >= 0) {
          start += newline + 1;
          chunks = [tail.subarray(newline + 1)];
        } else {
          // The newest record alone exceeds the budget. Find its beginning in bounded reads.
          while (start > 0) {
            const previous = Math.max(0, start - pageBytes);
            const block = read(previous, start - previous);
            const boundary = block.lastIndexOf(10) + 1;
            chunks.push(block.subarray(boundary));
            start = previous + boundary;
            if (boundary > 0) break;
          }
          chunks.reverse();
        }
      }
      const data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      return {
        messages: this.parseSessionMessages(data.toString("utf8")),
        cursor: start > 0 ? { before: start, device: dev, inode: ino, size } : null,
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  private parseSessionMessages(raw: string): SessionMessage[] {
    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const messages: SessionMessage[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as SessionMessage;
        messages.push(this.normalizeSessionMessage(parsed));
      } catch {
        // ignore malformed line
      }
    }
    return messages;
  }

  editSessionMessage(sessionId: string, target: SessionMessageTarget, tab: SessionMessageTab, text: string): void {
    this.updateSessionMessageHistory(sessionId, (messages) => editSessionMessageHistory(messages, target, tab, text));
  }

  deleteSessionMessage(sessionId: string, target: SessionMessageTarget): void {
    this.updateSessionMessageHistory(sessionId, (messages) => deleteSessionMessageHistory(messages, target));
  }

  private updateSessionMessageHistory(
    sessionId: string,
    update: (messages: SessionMessage[]) => SessionMessage[]
  ): void {
    const entry = this.getSession(sessionId);
    if (!entry) throw new Error("Session was not found.");
    if (this.isSessionRunning(sessionId)) throw new Error("Wait for the session to finish before editing messages.");
    const original = this.listSessionMessages(sessionId);
    const updated = update(original);
    const plan = refreshEditedToolPermissions(original, updated, (toolCalls) =>
      this.computeToolPermissions(sessionId, toolCalls)
    );
    this.replaceSessionHistory(sessionId, updated, reconcileSessionWaitState(entry, updated, plan));
  }

  private replaceSessionHistory(
    sessionId: string,
    messages: SessionMessage[],
    state?: SessionWaitState & { processes?: SessionEntry["processes"] }
  ): void {
    const normalized = messages.map((message) => this.normalizeSessionMessage(message));
    this.saveSessionMessages(sessionId, normalized);
    this.requestUsageAnchors.delete(sessionId);
    clearSessionState(sessionId);
    rebuildSessionStateFromHistory(sessionId, normalized);
    const latestAssistant = [...normalized].reverse().find((message) => message.role === "assistant");
    const params = latestAssistant?.messageParams as { reasoning_content?: string } | null | undefined;
    this.updateSessionEntry(sessionId, (entry) => ({
      ...entry,
      ...(state ?? reconcileSessionWaitState(entry, normalized)),
      assistantReply: latestAssistant?.content ?? null,
      assistantThinking: typeof params?.reasoning_content === "string" ? params.reasoning_content : null,
      assistantRefusal: null,
      updateTime: new Date().toISOString(),
    }));
  }

  listUndoTargets(sessionId: string): UndoTarget[] {
    const checkpoints = new Map<string, boolean>();
    return this.listSessionMessages(sessionId)
      .map((message, index) => ({ message, index }))
      .filter(({ message }) => this.isUndoTargetMessage(message))
      .map(({ message, index }) => {
        const hash = message.checkpointHash;
        if (hash && !checkpoints.has(hash)) {
          checkpoints.set(hash, this.canRestoreCheckpointHash(sessionId, hash));
        }
        return { message, index, canRestoreCode: hash ? checkpoints.get(hash)! : false };
      });
  }

  restoreSessionConversation(sessionId: string, messageId: string): SessionMessage[] {
    const messages = this.listSessionMessages(sessionId);
    const targetIndex = messages.findIndex((message) => message.id === messageId);
    if (targetIndex === -1) {
      throw new Error("Selected message was not found in this session.");
    }

    const now = new Date().toISOString();
    const precedingMessages = messages.slice(0, targetIndex);
    // Summaries may precede their source messages and contain content after the undo target.
    const keptMessages = messages[targetIndex].compacted
      ? precedingMessages
          .filter((message) => !message.meta?.isSummary)
          .map((message) => (message.compacted ? { ...message, compacted: false, updateTime: now } : message))
      : precedingMessages;
    this.replaceSessionHistory(sessionId, keptMessages, {
      toolCalls: null,
      status: "completed",
      failReason: null,
      askPermissions: undefined,
      processes: null,
    });
    return keptMessages;
  }

  restoreSessionCode(sessionId: string, messageId: string): void {
    this.assertAvailable(this.getWorkingDirectory(sessionId));
    const message = this.listSessionMessages(sessionId).find((item) => item.id === messageId);
    if (!message) {
      throw new Error("Selected message was not found in this session.");
    }
    if (!message.checkpointHash) {
      throw new Error("Selected message has no code checkpoint.");
    }
    this.restoreCheckpointHash(sessionId, message.checkpointHash);
  }

  private normalizeSessionMessage(message: SessionMessage): SessionMessage {
    if (message.role !== "tool") {
      return message;
    }

    const nextMeta = message.meta ? { ...message.meta } : undefined;
    const normalizedParamsMd = this.buildToolParamsSnippet(nextMeta?.function ?? null);
    if (nextMeta && normalizedParamsMd) {
      nextMeta.paramsMd = normalizedParamsMd;
    }

    const normalizedResultMd = typeof message.content === "string" ? this.buildToolResultSnippet(message.content) : "";
    if (nextMeta && normalizedResultMd) {
      nextMeta.resultMd = normalizedResultMd;
    }

    return {
      ...message,
      visible: typeof message.content === "string" ? !this.isInvisibleExecution(message.content) : message.visible,
      meta: nextMeta,
    };
  }

  private getProjectStorage(): {
    projectCode: string;
    projectDir: string;
    sessionsIndexPath: string;
  } {
    const projectCode = getProjectCode(this.getSourceRoot());
    const projectDir = path.join(os.homedir(), ".deepcode", "projects", projectCode);
    const sessionsIndexPath = path.join(projectDir, "sessions-index.json");
    return { projectCode, projectDir, sessionsIndexPath };
  }

  private getFileHistory(sessionId: string): GitFileHistory {
    return new GitFileHistory(this.getWorkingDirectory(sessionId), this.getFileHistoryGitDir());
  }

  private getFileHistoryGitDir(): string {
    const { projectDir } = this.getProjectStorage();
    return path.join(projectDir, "file-history", ".git");
  }

  private ensureFileHistorySession(sessionId: string): string | undefined {
    return this.getFileHistory(sessionId).ensureSession(sessionId);
  }

  private getCurrentCheckpointHash(sessionId: string): string | undefined {
    return this.getFileHistory(sessionId).getCurrentCheckpointHash(sessionId);
  }

  private recordUserPromptCheckpoint(sessionId: string): FileHistoryCheckpointResult {
    return this.getFileHistory(sessionId).recordTrackedFilesCheckpoint(sessionId, "User prompt checkpoint");
  }

  private prepareFileMutationCheckpoint(sessionId: string, filePath: string): void {
    const fileHistory = this.getFileHistory(sessionId);
    const previousHash = fileHistory.ensureSession(sessionId);
    if (!previousHash) {
      return;
    }
    this.updateLatestUserCheckpointHash(sessionId, undefined, previousHash);
    const nextHash = fileHistory.recordCheckpoint(sessionId, [filePath], "Pre-mutation checkpoint");
    if (nextHash && nextHash !== previousHash) {
      this.updateLatestUserCheckpointHash(sessionId, previousHash, nextHash);
    }
  }

  private recordFileMutationCheckpoint(sessionId: string, filePath: string): void {
    const fileHistory = this.getFileHistory(sessionId);
    fileHistory.ensureSession(sessionId);
    fileHistory.recordCheckpoint(sessionId, [filePath], "File mutation checkpoint");
  }

  private updateLatestUserCheckpointHash(sessionId: string, previousHash: string | undefined, nextHash: string): void {
    const messages = this.listSessionMessages(sessionId);
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (!message || !this.isUndoTargetMessage(message)) {
        continue;
      }
      if (message.checkpointHash && message.checkpointHash !== previousHash) {
        return;
      }
      messages[index] = {
        ...message,
        checkpointHash: nextHash,
        updateTime: new Date().toISOString(),
      };
      this.saveSessionMessages(sessionId, messages);
      return;
    }
  }

  private canRestoreCheckpointHash(sessionId: string, checkpointHash: string): boolean {
    return !this.isWorktreeMissing(sessionId) && this.getFileHistory(sessionId).canRestore(sessionId, checkpointHash);
  }

  private restoreCheckpointHash(sessionId: string, checkpointHash: string): void {
    this.getFileHistory(sessionId).restore(sessionId, checkpointHash);
  }

  private isUndoTargetMessage(message: SessionMessage): boolean {
    return message.role === "user" && message.visible && !message.meta?.isSummary;
  }

  private ensureProjectDir(): string {
    const { projectDir } = this.getProjectStorage();
    fs.mkdirSync(projectDir, { recursive: true });
    return projectDir;
  }

  private loadSessionsIndex(): SessionsIndex {
    const { sessionsIndexPath } = this.getProjectStorage();
    this.ensureProjectDir();

    if (!fs.existsSync(sessionsIndexPath)) {
      return { version: 1, entries: [], originalPath: this.getSourceRoot() };
    }

    try {
      const raw = fs.readFileSync(sessionsIndexPath, "utf8");
      const parsed = JSON.parse(raw) as SessionsIndex;
      const entries = Array.isArray(parsed.entries)
        ? parsed.entries.map((entry) => this.normalizeSessionEntry(entry))
        : [];
      return {
        version: 1,
        entries,
        originalPath: this.getSourceRoot(),
      };
    } catch {
      return { version: 1, entries: [], originalPath: this.getSourceRoot() };
    }
  }

  // CLI, ACP and VSCode processes can all update the same project index.
  // Keep the read/modify/rename transaction synchronous and callbacks outside it.
  private changeIndex<T>(change: (index: SessionsIndex, changed: Set<SessionEntry>) => T): T {
    this.ensureProjectDir();
    const { sessionsIndexPath } = this.getProjectStorage();
    const deadline = Date.now() + 2000;
    let unlock;
    for (;;) {
      try {
        unlock = lockfile.lockSync(sessionsIndexPath, { realpath: false });
        break;
      } catch (error) {
        // Windows can deny mkdir while another writer's lock directory is pending deletion.
        const { code } = error as NodeJS.ErrnoException;
        if ((code !== "ELOCKED" && !isWindowsIndexContention(code)) || Date.now() >= deadline) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    const changed = new Set<SessionEntry>();
    let result: T;
    try {
      const index = this.loadSessionsIndex();
      result = change(index, changed);
      if (result !== null) {
        reconcileAgentWaits(index.entries, changed);
        this.saveSessionsIndex(index);
      }
    } finally {
      unlock();
    }
    for (const entry of changed) this.onSessionEntryUpdated?.(entry);
    // A descendant settling can also complete an idle intermediate agent.
    for (const entry of changed) {
      if (entry.status === "completed" && entry.subagent?.delivery === "pending" && this.runtimes.has(entry.id))
        this.settleSubagent(entry.id);
    }
    return result;
  }

  private saveSessionsIndex(index: SessionsIndex): void {
    const { sessionsIndexPath } = this.getProjectStorage();
    this.ensureProjectDir();
    const normalized = {
      version: 1,
      entries: index.entries.map((entry) => ({
        ...entry,
        processes: this.serializeProcesses(entry.processes),
      })),
      originalPath: this.getSourceRoot(),
    };
    const tmp = sessionsIndexPath + "." + crypto.randomUUID() + ".tmp";
    try {
      fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2), "utf8");
      // Windows can briefly deny replacement while another process reads the index.
      // Keep the writer lock and retry the rename without unlinking the original.
      for (let delay = 10; ; delay *= 2) {
        try {
          fs.renameSync(tmp, sessionsIndexPath);
          break;
        } catch (error) {
          const { code } = error as NodeJS.ErrnoException;
          if (delay > 160 || !isWindowsIndexContention(code)) throw error;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
        }
      }
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  getSessionMessagesPath(sessionId: string): string {
    const { projectDir } = this.getProjectStorage();
    return path.join(projectDir, `${sessionId}.jsonl`);
  }

  private getSessionImagesDir(sessionId: string): string {
    const { projectDir } = this.getProjectStorage();
    return path.join(projectDir, "images", sessionId);
  }

  private getReadPermissionExemptPaths(sessionId: string): string[] {
    return [...this.getSkillScanRoots().map((entry) => entry.root), this.getSessionImagesDir(sessionId)];
  }

  private removeSessionMessages(sessionIds: string[]): void {
    for (const sessionId of sessionIds) {
      const messagePath = this.getSessionMessagesPath(sessionId);
      try {
        if (fs.existsSync(messagePath)) {
          fs.unlinkSync(messagePath);
        }
      } catch {
        // ignore delete failures
      }
    }
  }

  private cleanupSessionResources(
    sessionId: string,
    options: { removeMessages: boolean; processIds?: number[] }
  ): void {
    this.runtimes.get(sessionId)?.dispose();
    this.runtimes.delete(sessionId);
    this.bindings.delete(sessionId);
    const processIds = options.processIds ?? [];
    for (const pid of processIds) {
      const processControlKey = this.getProcessControlKey(sessionId, pid);
      if (!this.processTimeoutControls.has(processControlKey) && !this.liveProcessKeys.has(processControlKey)) {
        continue;
      }

      this.killTrackedProcess(processControlKey, pid);
    }

    this.requestUsageAnchors.delete(sessionId);
    this.sessionPermissionAllows.delete(sessionId);
    clearSessionState(sessionId);
    clearSessionWorkingDir(sessionId);
    if (options.removeMessages) {
      this.removeSessionMessages([sessionId]);
      try {
        fs.rmSync(this.getSessionImagesDir(sessionId), { recursive: true, force: true });
      } catch {
        // Ignore cleanup failures, matching message cleanup behavior.
      }
    }
  }

  private async persistUserHistory(message: SessionMessage): Promise<void> {
    try {
      await appendHistoryEntry(
        {
          session_id: message.sessionId,
          ts: Math.floor(Date.parse(message.createTime) / 1000),
          text: message.content ?? "",
        },
        this.getResolvedSettings().history
      );
    } catch {
      this.addSessionSystemMessage(message.sessionId, "Could not save prompt history.", true);
    }
  }

  private appendSessionMessage(sessionId: string, message: SessionMessage): void {
    this.ensureProjectDir();
    const messagePath = this.getSessionMessagesPath(sessionId);
    fs.appendFileSync(messagePath, `${JSON.stringify(message)}\n`, "utf8");
  }

  private saveSessionMessages(sessionId: string, messages: SessionMessage[]): void {
    this.ensureProjectDir();
    const messagePath = this.getSessionMessagesPath(sessionId);
    const payload = messages.map((message) => JSON.stringify(message)).join("\n");
    const temporaryPath = `${messagePath}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporaryPath, payload ? `${payload}\n` : "", "utf8");
      fs.renameSync(temporaryPath, messagePath);
    } finally {
      fs.rmSync(temporaryPath, { force: true });
    }
  }

  private updateSessionEntry(sessionId: string, updater: (entry: SessionEntry) => SessionEntry): SessionEntry | null {
    return this.changeIndex((index, changed) => {
      const position = index.entries.findIndex((entry) => entry.id === sessionId);
      if (position === -1) return null;
      const next = updater({ ...index.entries[position] });
      index.entries[position] = next;
      changed.add(next);
      return next;
    });
  }

  private buildUserMessage(sessionId: string, prompt: UserPromptContent): SessionMessage {
    const now = new Date().toISOString();

    return {
      id: crypto.randomUUID(),
      sessionId,
      role: "user",
      content: prompt.text ?? "",
      contentParams: null,
      messageParams: null,
      compacted: false,
      visible: true,
      createTime: now,
      updateTime: now,
      meta: {
        userPrompt: this.cloneUserPromptForMeta(prompt),
        isAnswers: prompt.isAnswers,
      },
      checkpointHash: this.getCurrentCheckpointHash(sessionId),
    };
  }

  private preparePromptImages(sessionId: string, prompt: UserPromptContent): UserPromptContent {
    const imageUrls = prompt.imageUrls?.filter(Boolean) ?? [];
    if (imageUrls.length === 0) {
      return prompt;
    }

    const preparedUrls: string[] = [];
    const imagesDir = this.getSessionImagesDir(sessionId);
    const createdPaths: string[] = [];
    try {
      for (let index = 0; index < imageUrls.length; index += 1) {
        const imageUrl = imageUrls[index];
        if (!imageUrl.startsWith("data:")) {
          if (imageUrl.startsWith("file:")) {
            const url = new URL(imageUrl);
            fileURLToPath(url);
            preparedUrls.push(url.href);
          } else {
            preparedUrls.push(imageUrl);
          }
          continue;
        }

        const image = this.decodePersistedPromptImage(imageUrl, index);
        fs.mkdirSync(imagesDir, { recursive: true });
        const imagePath = path.join(imagesDir, `${crypto.randomUUID()}${image.extension}`);
        fs.writeFileSync(imagePath, image.buffer, { flag: "wx", mode: 0o600 });
        createdPaths.push(imagePath);
        preparedUrls.push(pathToFileURL(imagePath).href);
      }
    } catch (error) {
      for (const imagePath of createdPaths) {
        try {
          fs.unlinkSync(imagePath);
        } catch {
          // Best-effort rollback of this submission only.
        }
      }
      try {
        fs.rmdirSync(imagesDir);
      } catch {
        // Preserve directories containing images from earlier prompts.
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to save pasted image: ${message}`);
    }

    return {
      ...prompt,
      imageUrls: preparedUrls,
    };
  }

  private decodePersistedPromptImage(dataUrl: string, index: number): PersistedPromptImage {
    const match = /^data:(image\/(?:gif|jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(dataUrl);
    if (!match) {
      throw new Error(`Image #${index + 1} is invalid or unsupported. Only GIF, JPEG, PNG, and WebP are supported.`);
    }

    const payload = match[2].replace(/[\r\n]/g, "");
    const buffer = Buffer.from(payload, "base64");
    const mimeType = match[1].toLowerCase();
    const extension =
      mimeType === "image/gif"
        ? ".gif"
        : mimeType === "image/png"
          ? ".png"
          : mimeType === "image/webp"
            ? ".webp"
            : ".jpg";
    return { buffer, extension };
  }

  private copySessionImagesForFork(
    sourceSessionId: string,
    targetSessionId: string,
    messages: SessionMessage[]
  ): SessionMessage[] {
    const sourceDir = this.getSessionImagesDir(sourceSessionId);
    if (!fs.existsSync(sourceDir)) {
      return messages;
    }

    const targetDir = this.getSessionImagesDir(targetSessionId);
    try {
      fs.mkdirSync(path.dirname(targetDir), { recursive: true });
      fs.cpSync(sourceDir, targetDir, { recursive: true, errorOnExist: true });
      const replacedPaths = replaceStringValues(messages, sourceDir, targetDir);
      return replaceStringValues(
        replacedPaths,
        pathToFileURL(sourceDir).href,
        pathToFileURL(targetDir).href
      ) as SessionMessage[];
    } catch (error) {
      try {
        fs.rmSync(targetDir, { recursive: true, force: true });
      } catch {
        // Keep the original copy error.
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to copy session images while forking: ${message}`);
    }
  }

  private appendPlanModeTransitionMessages(sessionId: string, wasEnabled: boolean, isEnabled: boolean): void {
    if (wasEnabled === isEnabled) {
      return;
    }

    if (isEnabled) {
      const prompt = getPlanModePrompt();
      if (prompt) {
        this.appendSessionMessage(sessionId, this.buildSystemMessage(sessionId, prompt));
      }
      this.appendSessionMessage(sessionId, this.buildSystemMessage(sessionId, PLAN_MODE_ON_STATUS_MESSAGE));
      return;
    }

    this.appendSessionMessage(sessionId, this.buildSystemMessage(sessionId, PLAN_MODE_OFF_STATUS_MESSAGE));
  }

  private renderInitCommandPrompt(): string {
    const templatePath = path.join(getExtensionRoot(), "templates", "prompts", "init_command.md.ejs");
    const template = fs.readFileSync(templatePath, "utf8");
    return ejs.render(template, {
      agentsMdFile: this.getEffectiveProjectAgentsMdFile(),
    });
  }

  private getEffectiveProjectAgentsMdFile(): string | null {
    return this.loadProjectAgentInstructions()?.displayPath ?? null;
  }

  private loadProjectAgentInstructions(): { content: string; displayPath: string } | null {
    const candidatePaths = [
      {
        absolutePath: path.join(this.projectRoot, ".deepcode", "AGENTS.md"),
        displayPath: "./.deepcode/AGENTS.md",
      },
      {
        absolutePath: path.join(this.projectRoot, "AGENTS.md"),
        displayPath: "./AGENTS.md",
      },
    ];

    for (const candidatePath of candidatePaths) {
      const content = this.readNonEmptyFile(candidatePath.absolutePath);
      if (content) {
        return {
          content,
          displayPath: candidatePath.displayPath,
        };
      }
    }

    return null;
  }

  private readNonEmptyFile(filePath: string): string | null {
    try {
      if (!fs.existsSync(filePath)) {
        return null;
      }
      const content = fs.readFileSync(filePath, "utf8").trim();
      return content || null;
    } catch {
      return null;
    }
  }

  private loadAgentInstructions(): string | null {
    const projectInstructions = this.loadProjectAgentInstructions();
    if (projectInstructions) {
      return projectInstructions.content;
    }

    return this.readNonEmptyFile(path.join(os.homedir(), ".deepcode", "AGENTS.md"));
  }

  private buildSystemMessage(
    sessionId: string,
    content: string,
    contentParams: unknown | null = null,
    visible = false,
    meta?: MessageMeta
  ): SessionMessage {
    const now = new Date().toISOString();
    return {
      id: crypto.randomUUID(),
      sessionId,
      role: "system",
      content,
      contentParams,
      messageParams: null,
      compacted: false,
      visible,
      createTime: now,
      updateTime: now,
      meta,
    };
  }

  private buildFollowUpMessage(sessionId: string, message: ToolExecutionFollowUpMessage): SessionMessage {
    const now = new Date().toISOString();
    return {
      id: crypto.randomUUID(),
      sessionId,
      role: message.role,
      content: message.content,
      contentParams: message.contentParams ?? null,
      messageParams: null,
      compacted: false,
      visible: message.visible ?? false,
      meta: { isToolFollowUp: true },
      createTime: now,
      updateTime: now,
    };
  }

  private buildSkillMessage(sessionId: string, content: string, skill: SkillInfo): SessionMessage {
    const now = new Date().toISOString();
    return {
      id: crypto.randomUUID(),
      sessionId,
      role: "system",
      content,
      contentParams: null,
      messageParams: null,
      compacted: false,
      visible: true,
      createTime: now,
      updateTime: now,
      meta: { skill: { ...skill, isLoaded: true } },
    };
  }

  private buildAssistantMessage(
    sessionId: string,
    content: string | null,
    toolCalls: unknown[] | null,
    reasoningContent?: string | null
  ): SessionMessage {
    const now = new Date().toISOString();
    const hasReasoningContent = reasoningContent != null;
    const messageParams: { tool_calls?: unknown[]; reasoning_content?: string } | null =
      toolCalls || hasReasoningContent ? {} : null;
    if (toolCalls) {
      messageParams!.tool_calls = toolCalls;
    }
    if (hasReasoningContent) {
      messageParams!.reasoning_content = reasoningContent;
    }
    return {
      id: crypto.randomUUID(),
      sessionId,
      role: "assistant",
      content,
      contentParams: null,
      messageParams,
      compacted: false,
      visible: (content || reasoningContent || "").trim() ? true : false,
      createTime: now,
      updateTime: now,
      meta: toolCalls ? { asThinking: true } : undefined,
    };
  }

  private normalizeLlmToolCalls(rawToolCalls: unknown[] | null | undefined, sessionId?: string): unknown[] | null {
    if (!Array.isArray(rawToolCalls) || rawToolCalls.length === 0) {
      return null;
    }

    let delegatedIds: Set<string> | undefined;
    return rawToolCalls.map((toolCall) => {
      if (!toolCall || typeof toolCall !== "object" || Array.isArray(toolCall)) {
        return toolCall;
      }

      const record = toolCall as Record<string, unknown>;
      const id = typeof record.id === "string" ? record.id.trim() : "";
      // Some providers reuse call IDs across turns. Keep durable agent links unambiguous
      // while retaining the stored ID when resuming an unfinished call.
      if (sessionId && id && parseToolCallForPermissions(record)?.function.name === "subagent") {
        delegatedIds ??= new Set(
          this.listSessions().flatMap(({ subagent }) =>
            subagent?.parentSessionId === sessionId ? [subagent.toolCallId] : []
          )
        );
        if (delegatedIds.has(id)) return { ...record, id: generateToolCallId() };
        delegatedIds.add(id);
      }
      if (id) {
        return toolCall;
      }

      return {
        ...record,
        id: generateToolCallId(),
      };
    });
  }

  private buildToolMessage(
    sessionId: string,
    toolCallId: string,
    content: string,
    toolFunction: unknown | null,
    resultMetadata?: Record<string, unknown>
  ): SessionMessage {
    const now = new Date().toISOString();
    const paramsMd = this.buildToolParamsSnippet(toolFunction);
    const resultMd = this.buildToolResultSnippet(content);
    const isInvisibleExecution = this.isInvisibleExecution(content);
    const skill = this.getToolResultSkill(resultMetadata);
    return {
      id: crypto.randomUUID(),
      sessionId,
      role: "tool",
      content,
      contentParams: null,
      messageParams: { tool_call_id: toolCallId },
      compacted: false,
      visible: !isInvisibleExecution,
      createTime: now,
      updateTime: now,
      meta: {
        function: toolFunction ?? undefined,
        paramsMd,
        resultMd,
        skill,
      },
    };
  }

  private getToolResultSkill(metadata?: Record<string, unknown>): SkillInfo | undefined {
    const skill = metadata?.skill;
    if (!skill || typeof skill !== "object" || Array.isArray(skill)) {
      return undefined;
    }
    const candidate = skill as Partial<SkillInfo>;
    if (
      typeof candidate.name !== "string" ||
      typeof candidate.path !== "string" ||
      typeof candidate.description !== "string"
    ) {
      return undefined;
    }
    return {
      name: candidate.name,
      path: candidate.path,
      description: candidate.description,
      isLoaded: candidate.isLoaded === true ? true : undefined,
      allowImplicitInvocation: candidate.allowImplicitInvocation === false ? false : undefined,
    };
  }

  private async loadSkillForToolBatch(
    sessionId: string,
    skillName: string,
    loadedSkillNames: Set<string>
  ): Promise<ToolExecutionResult> {
    if (loadedSkillNames.has(skillName)) {
      return { ok: true, name: "skill", output: `Skill already loaded: ${skillName}.` };
    }
    const result = await this.loadSkillByName(sessionId, skillName);
    if (this.getToolResultSkill(result.metadata)) {
      loadedSkillNames.add(skillName);
    }
    return result;
  }

  private async appendToolMessages(
    sessionId: string,
    toolCalls: unknown[],
    options: {
      permissionOverrides?: UserToolPermission[];
      messagePermissions?: MessageToolPermission[];
    } = {}
  ): Promise<{ waitingForUser: boolean; toolTimeMs: number }> {
    const loadedSkillNames = new Set<string>();
    const hooks: ToolExecutionHooks = {
      signal: this.runtimes.get(sessionId)?.controller?.signal,
      onProcessExit: (pid) => this.removeSessionProcess(sessionId, pid),
      onProcessStdout: (pid, chunk) => this.onProcessStdout?.(Number(pid), chunk, sessionId),
      onProcessTimeoutControl: (pid, control) => this.setSessionProcessTimeoutControl(sessionId, pid, control),
      onBackgroundProcessComplete: (completion) => this.addBackgroundProcessCompletionMessage(sessionId, completion),
      onBeforeFileMutation: (filePath) => this.prepareFileMutationCheckpoint(sessionId, filePath),
      writeFile: this.writeFile ? (request) => this.writeFile!(request, sessionId) : undefined,
      onSpawnSubagent: (toolCallId, task) => this.spawnSubagent(sessionId, toolCallId, task),
      onAfterFileMutation: (filePath) => this.recordFileMutationCheckpoint(sessionId, filePath),
      onPluginRateLimitExceeded: (tool) => this.recordPluginRateLimitExceeded(sessionId, tool),
      onLoadSkill: (skillName) => this.loadSkillForToolBatch(sessionId, skillName, loadedSkillNames),
      shouldStop: () => this.isInterrupted(sessionId),
    };
    const parsedToolCalls = toolCalls
      .map((toolCall) => parseToolCallForPermissions(toolCall))
      .filter((toolCall): toolCall is PermissionToolCall => Boolean(toolCall));
    let waitingForUser = false;
    let toolTimeMs = 0;
    const followUpMessages: SessionMessage[] = [];
    for (const toolCall of parsedToolCalls) {
      if (hooks.shouldStop?.()) break;
      const blockedResult = buildPermissionToolExecution(toolCall, options);
      if (!blockedResult) this.onToolStart?.(toolCall.id, sessionId);
      let executions: ToolCallExecution[];
      if (blockedResult) {
        executions = [blockedResult];
      } else {
        const startedAt = Date.now();
        try {
          executions = await this.toolExecutor.executeToolCalls(sessionId, [toolCall], {
            ...hooks,
            onProcessStart: (pid, command) => this.addSessionProcess(sessionId, pid, command, toolCall),
          });
        } finally {
          toolTimeMs += Math.max(0, Date.now() - startedAt);
        }
      }
      if (this.isInterrupted(sessionId)) return { waitingForUser: false, toolTimeMs };

      // Publish each result before starting the next command so Process Output can retain it.
      for (const execution of executions) {
        if (execution.result.awaitUserResponse === true) waitingForUser = true;
        const toolFunction = this.messageConverter.findToolFunction(toolCalls, execution.toolCallId);
        const toolMessage = this.buildToolMessage(
          sessionId,
          execution.toolCallId,
          execution.content,
          toolFunction,
          execution.result.name === "skill" ? execution.result.metadata : undefined
        );
        if (execution.result.name === "subagent" && execution.result.ok)
          toolMessage.meta = { ...toolMessage.meta, subagent: execution.result.metadata?.subagent as SubagentLink };
        this.appendSessionMessage(sessionId, toolMessage);
        this.onAssistantMessage(toolMessage, true);
        for (const followUpMessage of execution.result.followUpMessages ?? []) {
          followUpMessages.push(this.buildFollowUpMessage(sessionId, followUpMessage));
        }
      }
    }

    for (const followUpMessage of followUpMessages) {
      this.appendSessionMessage(sessionId, followUpMessage);
    }
    return { waitingForUser, toolTimeMs };
  }

  private cloneUserPromptForMeta(prompt: UserPromptContent): UserPromptContent {
    // Session grants are deliberately excluded: restoring history must not restore authorization.
    return {
      text: prompt.text,
      imageUrls: prompt.imageUrls ? [...prompt.imageUrls] : undefined,
      skills: prompt.skills ? prompt.skills.map((skill) => ({ ...skill })) : undefined,
      permissions: prompt.permissions ? prompt.permissions.map((permission) => ({ ...permission })) : undefined,
      alwaysAllows: prompt.alwaysAllows ? [...prompt.alwaysAllows] : undefined,
      planMode: prompt.planMode,
      isAnswers: prompt.isAnswers,
    };
  }

  private hasTrailingPendingToolCalls(sessionId: string): boolean {
    return (
      this.messageConverter.getTrailingPendingToolCallMessage(this.listSessionMessages(sessionId)).toolCalls.length > 0
    );
  }

  private async appendDeferredPermissionPrompt(
    sessionId: string,
    userPrompt: UserPromptContent | undefined,
    controller: AbortController
  ): Promise<void> {
    if (!userPrompt || this.isContinuePrompt(userPrompt)) {
      return;
    }
    const text = userPrompt.text ?? "";
    const hasUserContent =
      text.trim().length > 0 ||
      (Array.isArray(userPrompt.imageUrls) && userPrompt.imageUrls.length > 0) ||
      (Array.isArray(userPrompt.skills) && userPrompt.skills.length > 0);
    if (!hasUserContent) {
      return;
    }
    await this.appendUserPrompt(sessionId, userPrompt, controller.signal);
  }

  private buildToolParamsSnippet(toolFunction: unknown | null): string {
    if (!toolFunction || typeof toolFunction !== "object") {
      return "";
    }
    const args = (toolFunction as { arguments?: unknown }).arguments;
    const toolName = (toolFunction as { name?: unknown }).name;
    if (typeof args !== "string") {
      return "";
    }
    const trimmed = args.trim();
    if (!trimmed) {
      return "";
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return this.formatToolParamsSnippet(
          typeof toolName === "string" ? toolName : null,
          parsed as Record<string, unknown>
        );
      }
    } catch {
      // fall back to raw string
    }
    return trimmed;
  }

  private formatToolParamsSnippet(toolName: string | null, args: Record<string, unknown>): string {
    if (toolName === "bash") {
      const command = typeof args.command === "string" ? args.command.trim() : "";
      const description = typeof args.description === "string" ? args.description.trim() : "";
      if (command && description) {
        return `${command}  # ${description}`;
      }
      if (command) {
        return command;
      }
      if (description) {
        return description;
      }
    } else if (toolName === "UpdatePlan") {
      return typeof args.explanation === "string" ? args.explanation.trim() : "";
    } else if (toolName === "write") {
      return typeof args.file_path === "string" ? args.file_path.trim() : "";
    } else if (toolName === "UnderstandImage") {
      return typeof args.image_path === "string" ? args.image_path.trim() : "";
    } else if (toolName === "edit") {
      const filePath = typeof args.file_path === "string" ? args.file_path.trim() : "";
      if (filePath) {
        return filePath;
      }
      return typeof args.snippet_id === "string" ? args.snippet_id.trim() : "";
    }

    const firstKey = Object.keys(args)[0];
    if (!firstKey) {
      return "";
    }

    const value = args[firstKey];
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if ((toolName === "read" || toolName === "ReadImage") && text.startsWith(this.projectRoot)) {
      return text.slice(this.projectRoot.length).replace(/^[\\/]/, "");
    }
    return text;
  }

  private buildToolResultSnippet(content: string): string {
    const trimmed = content.trim();
    if (!trimmed) {
      return "";
    }

    const maxLength = 2000;

    try {
      const parsed = JSON.parse(content) as { output?: unknown };
      if (parsed.output !== undefined) {
        if (typeof parsed.output === "string") {
          return this.formatToolResultSnippet(parsed.output, maxLength);
        }
        return this.formatToolResultSnippet(JSON.stringify(parsed.output), maxLength);
      }
    } catch {
      // fall back to raw content
    }

    return this.formatToolResultSnippet(content, maxLength);
  }

  private formatToolResultSnippet(value: string, maxLength: number): string {
    if (value.length <= maxLength) {
      return value;
    }
    return `${value.slice(0, maxLength)}... (total ${value.length} chars)`;
  }

  private isInvisibleExecution(content: string): boolean {
    if (!content.trim()) {
      return false;
    }
    try {
      const parsed = JSON.parse(content) as { name?: unknown; ok?: unknown };
      return parsed.name === "bash" && parsed.ok !== true;
    } catch {
      return false;
    }
  }

  private maybeNotifySessionStatus(
    sessionId: string,
    notifyCommand: string | undefined,
    startedAt: number,
    configuredEnv: Record<string, string> = {}
  ): void {
    if (!notifyCommand) {
      return;
    }

    const session = this.getSession(sessionId);
    if (
      !session ||
      (session.status !== "completed" &&
        session.status !== "failed" &&
        session.status !== "waiting_for_user" &&
        session.status !== "ask_permission")
    ) {
      return;
    }

    // Find the last assistant message body for the BODY env variable.
    let body: string | undefined;
    const messages = this.listSessionMessages(sessionId);
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg && msg.role === "assistant" && msg.content) {
        body = msg.content;
        break;
      }
    }

    launchNotifyScript(notifyCommand, Date.now() - startedAt, this.projectRoot, undefined, configuredEnv, {
      sessionId,
      status: session.status,
      failReason: session.failReason ?? undefined,
      body,
      title: session.summary ?? undefined,
    });
  }

  private addSessionProcess(
    sessionId: string,
    processId: string | number,
    command: string,
    toolCall?: PermissionToolCall
  ): void {
    const args = toolCall ? JSON.parse(toolCall.function.arguments) : {};
    const now = new Date().toISOString();
    this.liveProcessKeys.add(this.getProcessControlKey(sessionId, processId));
    this.updateSessionEntry(sessionId, (entry) => {
      const processes = new Map(entry.processes ?? []);
      processes.set(String(processId), {
        startTime: now,
        command,
        toolCallId: toolCall?.id,
        runInBackground: args.run_in_background === true || args.run_in_background === "true",
      });
      return {
        ...entry,
        processes,
        updateTime: now,
      };
    });
  }

  private addBackgroundProcessCompletionMessage(
    sessionId: string,
    completion: {
      command: string;
      outputPath: string;
      ok: boolean;
      exitCode: number | null;
      signal: string | null;
      error?: string;
      completedAtMs: number;
      startedAtMs: number;
    }
  ): void {
    const status = completion.ok ? "completed" : "failed";
    const exitText =
      completion.exitCode !== null
        ? `exit code ${completion.exitCode}`
        : completion.signal
          ? `signal ${completion.signal}`
          : completion.error || "unknown status";
    const durationMs = Math.max(0, completion.completedAtMs - completion.startedAtMs);
    const baseContent =
      `Background command "${completion.command}" ${status} with ${exitText} ` +
      `after ${this.formatBackgroundDuration(durationMs)}. Output: ${completion.outputPath}`;
    const logTail = completion.ok ? null : this.buildBackgroundFailureLogTailSlice(completion.outputPath);
    const content = logTail ? `${baseContent}\n${logTail}` : baseContent;
    this.addSessionSystemMessage(sessionId, content, true);
  }

  private buildBackgroundFailureLogTailSlice(outputPath: string): string | null {
    const tail = this.readTextFileTail(outputPath, BACKGROUND_FAILURE_LOG_TAIL_CHARS);
    if (!tail || !tail.content) {
      return null;
    }
    const prefix = tail.truncated ? `(${tail.totalBytes} bytes)...\n` : "";
    return [
      `<background_task_failure_log path="${outputPath}">`,
      `${prefix}${tail.content}`,
      "</background_task_failure_log>",
    ].join("\n");
  }

  private readTextFileTail(
    filePath: string,
    maxChars: number
  ): { content: string; totalBytes: number; truncated: boolean } | null {
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size <= 0) {
        return null;
      }
      const content = readTextFileWithMetadata(filePath).content;
      return {
        content: content.slice(-maxChars).trimEnd(),
        totalBytes: stat.size,
        truncated: content.length > maxChars,
      };
    } catch {
      return null;
    }
  }

  private formatBackgroundDuration(durationMs: number): string {
    if (durationMs < 1000) {
      return `${durationMs}ms`;
    }
    const seconds = Math.round(durationMs / 1000);
    if (seconds < 60) {
      return `${seconds}s`;
    }
    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = seconds % 60;
    return remainingSeconds > 0 ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
  }

  private recordPluginRateLimitExceeded(sessionId: string, tool: PluginRateLimitedTool): void {
    this.updateSessionEntry(sessionId, (entry) => ({
      ...entry,
      pluginRateLimitedTool: entry.pluginRateLimitedTool === "UnderstandImage" ? entry.pluginRateLimitedTool : tool,
      updateTime: new Date().toISOString(),
    }));
  }

  private removeSessionProcess(sessionId: string, processId: string | number): void {
    const now = new Date().toISOString();
    const processControlKey = this.getProcessControlKey(sessionId, processId);
    this.processTimeoutControls.delete(processControlKey);
    this.liveProcessKeys.delete(processControlKey);
    this.updateSessionEntry(sessionId, (entry) => {
      const processes = new Map(entry.processes ?? []);
      processes.delete(String(processId));
      return {
        ...entry,
        processes: processes.size > 0 ? processes : null,
        updateTime: now,
      };
    });
  }

  private setSessionProcessTimeoutControl(
    sessionId: string,
    processId: string | number,
    control: ProcessTimeoutControl | null
  ): void {
    const key = this.getProcessControlKey(sessionId, processId);
    if (!control) {
      this.processTimeoutControls.delete(key);
      return;
    }

    this.processTimeoutControls.set(key, control);
    this.updateSessionProcessTimeout(sessionId, processId, control.getInfo());
  }

  private updateSessionProcessTimeout(sessionId: string, processId: string | number, info: ProcessTimeoutInfo): void {
    const now = new Date().toISOString();
    this.updateSessionEntry(sessionId, (entry) => {
      const processes = new Map(entry.processes ?? []);
      const pid = String(processId);
      const processInfo = processes.get(pid);
      if (!processInfo) {
        return entry;
      }
      processes.set(pid, {
        ...processInfo,
        timeoutMs: info.timeoutMs,
        deadlineAt: new Date(info.deadlineAtMs).toISOString(),
        timedOut: info.timedOut,
      });
      return {
        ...entry,
        processes,
        updateTime: now,
      };
    });
  }

  private buildBashTimeoutAdjustment(processId: string, info: ProcessTimeoutInfo): BashTimeoutAdjustment {
    return {
      processId,
      timeoutMs: info.timeoutMs,
      deadlineAt: new Date(info.deadlineAtMs).toISOString(),
      timedOut: info.timedOut,
    };
  }

  private getProcessControlKey(sessionId: string, processId: string | number): string {
    return `${sessionId}:${String(processId)}`;
  }

  private killLiveProcesses(): void {
    for (const processControlKey of Array.from(this.liveProcessKeys)) {
      const processId = this.getProcessIdFromControlKey(processControlKey);
      if (processId === null) {
        this.liveProcessKeys.delete(processControlKey);
        continue;
      }
      this.killTrackedProcess(processControlKey, processId);
    }
  }

  private killTrackedProcess(processControlKey: string, processId: number): void {
    const killedGroup = killProcessTree(processId, "SIGKILL");
    if (!killedGroup) {
      try {
        process.kill(processId, "SIGKILL");
      } catch {
        // Ignore process-kill failures during cleanup.
      }
    }
    this.processTimeoutControls.delete(processControlKey);
    this.liveProcessKeys.delete(processControlKey);
  }

  private getProcessIdFromControlKey(processControlKey: string): number | null {
    const separatorIndex = processControlKey.lastIndexOf(":");
    const rawProcessId = separatorIndex >= 0 ? processControlKey.slice(separatorIndex + 1) : processControlKey;
    const processId = Number(rawProcessId);
    return Number.isInteger(processId) && processId > 0 ? processId : null;
  }

  private getProcessIds(processes: Map<string, SessionProcessEntry> | null): number[] {
    if (!processes) {
      return [];
    }
    const ids: number[] = [];
    for (const pid of processes.keys()) {
      const parsed = Number(pid);
      if (Number.isInteger(parsed) && parsed > 0) {
        ids.push(parsed);
      }
    }
    return ids;
  }

  private normalizeSessionEntry(entry: unknown): SessionEntry {
    const value = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
    return {
      id: typeof value.id === "string" ? value.id : crypto.randomUUID(),
      worktreePath:
        typeof value.worktreePath === "string" && path.isAbsolute(value.worktreePath)
          ? value.worktreePath
          : this.getSourceRoot(),
      workingDirectory:
        typeof value.workingDirectory === "string" &&
        typeof value.worktreePath === "string" &&
        path.isAbsolute(value.workingDirectory) &&
        containsDirectory(value.worktreePath, value.workingDirectory)
          ? value.workingDirectory
          : undefined,
      summary: typeof value.summary === "string" ? value.summary : null,
      autoTitlePending: value.autoTitlePending === true,
      assistantReply: typeof value.assistantReply === "string" ? value.assistantReply : null,
      assistantThinking: typeof value.assistantThinking === "string" ? value.assistantThinking : null,
      assistantRefusal: typeof value.assistantRefusal === "string" ? value.assistantRefusal : null,
      toolCalls: Array.isArray(value.toolCalls) ? value.toolCalls : null,
      status: this.normalizeSessionStatus(value.status),
      failReason: typeof value.failReason === "string" ? value.failReason : null,
      usage: (value.usage as ModelUsage) ?? null,
      usagePerModel: this.normalizeUsagePerModel(value),
      stats: this.normalizeSessionStats(value.stats),
      activeTokens: typeof value.activeTokens === "number" ? value.activeTokens : 0,
      createTime: typeof value.createTime === "string" ? value.createTime : new Date().toISOString(),
      updateTime: typeof value.updateTime === "string" ? value.updateTime : new Date().toISOString(),
      processes: this.deserializeProcesses(value.processes),
      askPermissions: normalizeAskPermissions(value.askPermissions),
      planMode: value.planMode === true,
      usingPlus: value.usingPlus === true,
      pluginRateLimitedTool: this.normalizePluginRateLimitedTool(value.pluginRateLimitedTool),
      subagent: normalizeSubagent(value.subagent, value.assistantReply ?? value.failReason),
      forkedFrom: this.normalizeForkedFrom(value.forkedFrom),
    };
  }

  private normalizePluginRateLimitedTool(value: unknown): PluginRateLimitedTool | undefined {
    return value === "UnderstandImage" || value === "WebSearch" ? value : undefined;
  }

  private normalizeForkedFrom(value: unknown): SessionEntry["forkedFrom"] {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return undefined;
    }
    const forkedFrom = value as Record<string, unknown>;
    if (
      typeof forkedFrom.sessionId !== "string" ||
      !forkedFrom.sessionId ||
      typeof forkedFrom.messageId !== "string" ||
      !forkedFrom.messageId
    ) {
      return undefined;
    }
    return {
      sessionId: forkedFrom.sessionId,
      messageId: forkedFrom.messageId,
    };
  }

  private normalizeSessionStatus(status: unknown): SessionStatus {
    if (
      status === "failed" ||
      status === "pending" ||
      status === "processing" ||
      status === "waiting_for_agent" ||
      status === "waiting_for_user" ||
      status === "completed" ||
      status === "interrupted" ||
      status === "ask_permission" ||
      status === "permission_denied"
    ) {
      return status;
    }
    return "pending";
  }

  private normalizeUsagePerModel(entry: Record<string, unknown>): Record<string, ModelUsage> | null {
    if (!Object.prototype.hasOwnProperty.call(entry, "usagePerModel")) {
      return null;
    }
    if (!isUsageRecord(entry.usagePerModel)) {
      return null;
    }
    const usagePerModel: Record<string, ModelUsage> = {};
    for (const [model, usage] of Object.entries(entry.usagePerModel)) {
      if (!model || !isUsageRecord(usage)) {
        continue;
      }
      usagePerModel[model] = usage as ModelUsage;
    }
    return usagePerModel;
  }

  private normalizeSessionStats(value: unknown): SessionStats {
    const source = isUsageRecord(value) ? value : {};
    const numberOrZero = (key: keyof SessionStats): number => {
      const candidate = source[key];
      return typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0 ? candidate : 0;
    };
    return {
      turns: numberOrZero("turns"),
      steps: numberOrZero("steps"),
      llmTimeMs: numberOrZero("llmTimeMs"),
      decodeTimeMs: numberOrZero("decodeTimeMs"),
      ttftMs: numberOrZero("ttftMs"),
      ttftCount: numberOrZero("ttftCount"),
      toolTimeMs: numberOrZero("toolTimeMs"),
      outputTokens: numberOrZero("outputTokens"),
    };
  }

  private deserializeProcesses(value: unknown): Map<string, SessionProcessEntry> | null {
    if (!value || typeof value !== "object") {
      return null;
    }
    const processes = new Map<string, SessionProcessEntry>();
    for (const [pid, entry] of Object.entries(value as Record<string, unknown>)) {
      if (!pid) {
        continue;
      }
      if (typeof entry === "string") {
        // Backward compatibility for old format where just stored start time
        processes.set(pid, { startTime: entry, command: "Running process..." });
      } else if (typeof entry === "object" && entry !== null) {
        const obj = entry as {
          startTime?: unknown;
          command?: unknown;
          toolCallId?: unknown;
          runInBackground?: unknown;
          timeoutMs?: unknown;
          deadlineAt?: unknown;
          timedOut?: unknown;
        };
        const startTime = typeof obj.startTime === "string" ? obj.startTime : new Date().toISOString();
        const command = typeof obj.command === "string" ? obj.command : "Running process...";
        processes.set(pid, {
          startTime,
          command,
          toolCallId: typeof obj.toolCallId === "string" ? obj.toolCallId : undefined,
          runInBackground: typeof obj.runInBackground === "boolean" ? obj.runInBackground : undefined,
          timeoutMs: typeof obj.timeoutMs === "number" ? obj.timeoutMs : undefined,
          deadlineAt: typeof obj.deadlineAt === "string" ? obj.deadlineAt : undefined,
          timedOut: typeof obj.timedOut === "boolean" ? obj.timedOut : undefined,
        });
      }
    }
    return processes.size > 0 ? processes : null;
  }

  private serializeProcesses(
    processes: Map<string, SessionProcessEntry> | null
  ): Record<string, SessionProcessEntry> | null {
    if (!processes || processes.size === 0) {
      return null;
    }
    const serialized: Record<string, SessionProcessEntry> = {};
    for (const [pid, entry] of processes.entries()) {
      serialized[pid] = entry;
    }
    return serialized;
  }
}
