// Core library public API — used by both CLI and VSCode companion.

// Settings
export {
  resolveApiKeySetup,
  submitApiKey,
  verifyAndSavePlusKey,
  type ApiKeySetup,
  type PlusSetupDependencies,
} from "./api-key-setup";
export {
  resolveCurrentSettings,
  resolveSettings,
  resolveSettingsSources,
  readSettings,
  readProjectSettings,
  writeSettings,
  writeUserApiKey,
  writeProjectSettings,
  writeModelConfigSelection,
  writeReasoningSummarySelection,
  applyModelConfigSelection,
  modelConfigKey,
  getUserSettingsPath,
  getProjectSettingsPath,
  getDefaultSettingsTarget,
  readDeepcodePlusApiKey,
  readDeepcodePlusSettings,
  getDefaultContextWindow,
  getDefaultAutoCompactWindow,
  DEFAULT_MODEL,
  DEFAULT_BASE_URL,
  DEFAULT_FILES_API_TIMEOUT_MS,
  DEFAULT_FILE_EXPIRES_AFTER_SECONDS,
  DEFAULT_FILE_REFRESH_MARGIN_SECONDS,
  DEFAULT_FILE_QUOTA_CLEANUP_BATCH,
  DEFAULT_MAX_REQUEST_FILES_BYTES,
  DEFAULT_MAX_SESSION_ENTRIES,
  MAX_FILES_API_TIMEOUT_MS,
  ATLASCLOUD_DEFAULT_MODEL,
  ATLASCLOUD_BASE_URL,
  PERMISSION_SCOPES,
} from "./settings";
export {
  readPermissionSettingsEdit,
  getPermissionScopeSelection,
  applyPermissionSettingsChanges,
  previewPermissionSettings,
  writePermissionSettingsChanges,
} from "./permission-settings";
export type {
  PermissionScopeSelection,
  PermissionSettingsChanges,
  PermissionSettingsEdit,
} from "./permission-settings";
export type {
  DeepcodePlusSettings,
  SubscriptionPlan,
  DeepcodingSettings,
  SubagentSettings,
  ExperimentalSettings,
  ResolvedExperimentalSettings,
  ReasoningSummaryMode,
  SettingsTrace,
  ResolvedDeepcodingSettings,
  ModelConfigSelection,
  SettingsTarget,
  PermissionScope,
  PermissionSettings,
  PermissionDefaultMode,
  McpServerConfig,
  ReasoningEffort,
  StatusLineSettings,
  ResolvedStatusLineSettings,
  StatusLineProviderConfig,
} from "./settings";

// Session
export type { SubagentInfo, SubagentTask, SubagentLink } from "./subagent";
export { SessionManager, getProjectCode, getCompactPromptTokenThreshold } from "./session";
export { isValidSessionId } from "./common/session-id";
export type {
  SessionMessage,
  SessionHistoryCursor,
  SessionEntry,
  SessionStatus,
  SessionsIndex,
  SessionMessageRole,
  MessageMeta,
  UndoTarget,
  UserPromptContent,
  SkillInfo,
  ModelUsage,
  SessionStats,
  SessionProcessEntry,
  BashTimeoutAdjustment,
  LlmStreamProgress,
  LlmRetryEvent,
  SessionManagerOptions,
} from "./session";

// Prompt utilities
export {
  getSystemPrompt,
  getCompactPrompt,
  getRuntimeContext,
  getPlanModePrompt,
  getExtensionRoot,
  getTools,
  buildSkillDocumentsPrompt,
} from "./prompt";
export type { ToolDefinition, SkillPromptDocument, PromptToolOptions } from "./prompt";

// Tools
export { ToolExecutor } from "./tools/executor";
export type {
  CreateOpenAIClient,
  EditorFileWriter,
  OpenAIClientResult,
  ToolCall,
  ToolExecutionContext,
  ToolExecutionHooks,
  ToolExecutionResult,
  ToolHandler,
  ToolCallExecution,
  ProcessTimeoutInfo,
  ProcessTimeoutControl,
  BackgroundProcessCompletion,
  ToolExecutionFollowUpMessage,
  PluginRateLimitedTool,
  SharpLoader,
} from "./common/tool-types";

// Tool handlers
export { handleBashTool, clearSessionWorkingDir } from "./tools/bash-handler";
export { handleReadTool } from "./tools/read-handler";
export { handleReadImageTool } from "./tools/read-image-handler";
export { handleWriteTool } from "./tools/write-handler";
export { handleEditTool } from "./tools/edit-handler";
export { handleUpdatePlanTool } from "./tools/update-plan-handler";
export { handleUnderstandImageTool } from "./tools/understand-image-handler";
export { handleWebSearchTool } from "./tools/web-search-handler";
export { getCurrentToolCallBatch } from "./common/tool-call-batch";
export { handleAskUserQuestionTool, parseQuestions as parseUserQuestions } from "./tools/ask-user-question-handler";

// MCP
export { McpManager } from "./mcp/mcp-manager";
export { McpClient } from "./mcp/mcp-client";
export type { McpServerStatus } from "./mcp/mcp-manager";

// Common utilities
export {
  createOpenAIClient,
  createOpenAIClientFactory,
  resolveOpenAIConnection,
  DEEPCODE_PLUS_BASE_URL,
} from "./common/openai-client";
export { buildThinkingRequestOptions } from "./common/openai-thinking";
export { readTextFileWithMetadata, writeTextFile, buildDiffPreview, ensureParentDirectory } from "./common/file-utils";
export { normalizeFilePath, getSnippet, clearSessionState, recordFileState, getFileState } from "./common/state";
export { GitFileHistory } from "./common/file-history";
export { killProcessTree } from "./common/process-tree";
export { TENCENT_MIRROR_REGISTRY } from "./common/npm-registry";
export { launchNotifyScript } from "./common/notify";
export { reportNewPrompt } from "./common/telemetry";
export { APP_IDENTITY, attributionHeaders, userAgent, withAttributionHeaders } from "./common/attribution";
export { DEEPSEEK_V4_MODELS, supportsMultimodal, defaultsToThinkingMode } from "./common/model-capabilities";
export type { MultimodalMode } from "./common/model-capabilities";
export { findGitBashPath, resolveShellPath, setShellIfWindows } from "./common/shell-utils";
export { logApiError } from "./common/error-logger";
export { logOpenAIChatCompletionDebug } from "./common/debug-logger";
export { describeLlmError, getLlmErrorDetails } from "./common/llm-error";
export type { LlmErrorDetails } from "./common/llm-error";
export {
  clampBashTimeoutMs,
  DEFAULT_BASH_TIMEOUT_MS,
  BASH_TIMEOUT_INCREMENT_MS,
  BASH_TIMEOUT_DECREMENT_MS,
} from "./common/bash-timeout";
export { executeValidatedTool, semanticBoolean } from "./common/validate";
export { OpenAIMessageConverter } from "./common/openai-message-converter";
export {
  computeToolCallPermissions,
  buildPermissionToolExecution,
  hasUserPermissionReplies,
  appendProjectPermissionAllows,
  normalizeAskPermissions,
  parseToolCallForPermissions,
} from "./common/permissions";
export type {
  AskPermissionRequest,
  AskPermissionScope,
  BashPermissionScope,
  MessageToolPermission,
  PermissionDecision,
  PermissionReply,
  PermissionToolCall,
  UserToolPermission,
} from "./common/permissions";

// State types
export type { FileState, FileSnippet, FileLineEnding } from "./common/state";
export type { FileReadMetadata } from "./common/file-utils";

export {
  checkPlusSubscription,
  getPlusApiKeyRegion,
  withPlusSubscription,
  normalizePlusApiKey,
  resolveEffectivePlusSettings,
  writeDeepcodePlusApiKey,
} from "./common/plus-subscription";
export type { PlusSubscriptionStatus, OpenAIConnection, OpenAIConnectionContext } from "./common/plus-subscription";

export { getDiffDetails, getDiffFilePath, parseLegacyDiffPreview } from "./common/diff-preview";
export type { DiffDetails, DiffLine } from "./common/diff-preview";

export {
  appendHistoryEntry,
  getMessageHistoryPath,
  getHistoryRevision,
  readHistoryBatch,
  HistoryChangedError,
  isUserHistoryMessage,
  resolveHistorySettings,
  DEFAULT_HISTORY_SETTINGS,
} from "./common/message-history";
export type {
  HistorySettings,
  ResolvedHistorySettings,
  HistoryEntry,
  HistoryCursor,
  HistoryBatch,
} from "./common/message-history";

export type { PromptContent, QueuedMessage, QueuePausedReason } from "./prompt-queue";

export type { SessionMessageTarget, SessionMessageTab } from "./session-message-edit";
export { getSourceRoot, type WorktreeEntry } from "./worktrees";
