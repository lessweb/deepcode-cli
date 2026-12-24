import type { SubagentTask, SubagentLink } from "../subagent";
import type OpenAI from "openai";
import type sharp from "sharp";
import type { ReasoningEffort } from "../settings";

export type CreateOpenAIClient = {
  (): OpenAIClientResult;
  prepare?: (signal?: AbortSignal) => Promise<void>;
};

export type OpenAIClientResult = {
  client: OpenAI | null;
  apiKey?: string;
  model: string;
  baseURL?: string;
  temperature?: number;
  thinkingEnabled: boolean;
  reasoningEffort?: ReasoningEffort;
  debugLogEnabled?: boolean;
  telemetryEnabled?: boolean;
  notify?: string;
  webSearchTool?: string;
  deepseekSearchApiEnabled?: boolean;
  env?: Record<string, string>;
  machineId?: string;
  plusApiKey?: string;
  usingPlus?: boolean;
  configurationError?: string;
};

export type ToolCall = {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
};

export type PluginRateLimitedTool = "UnderstandImage" | "WebSearch";

export type SharpLoader = () => Promise<typeof sharp>;

/** Call beforeWrite immediately before applying an edit. Return "local" only before attempting any write. */
export type EditorFileWriter = (request: {
  filePath: string;
  /** Target text including the file's line endings and any byte order mark. */
  content: string;
  /** LF-normalized disk text, or null for a new file. */
  previousContent: string | null;
  encoding: BufferEncoding;
  signal?: AbortSignal;
  beforeWrite: () => void;
}) => Promise<void | "local">;

export type ToolExecutionContext = {
  signal?: AbortSignal;
  sessionId: string;
  projectRoot: string;
  toolCall: ToolCall;
  createOpenAIClient?: CreateOpenAIClient;
  loadSharp?: SharpLoader;
  writeFile?: EditorFileWriter;
  onProcessStart?: (processId: string | number, command: string) => void;
  onProcessExit?: (processId: string | number) => void;
  onProcessStdout?: (processId: string | number, chunk: string) => void;
  onProcessTimeoutControl?: (processId: string | number, control: ProcessTimeoutControl | null) => void;
  onBackgroundProcessComplete?: (completion: BackgroundProcessCompletion) => void;
  onBeforeFileMutation?: (filePath: string) => void;
  onAfterFileMutation?: (filePath: string) => void;
  onPluginRateLimitExceeded?: (tool: PluginRateLimitedTool) => void;
  onSpawnSubagent?: (toolCallId: string, task: SubagentTask) => SubagentLink;
  onLoadSkill?: (skillName: string) => Promise<ToolExecutionResult>;
  bashTimeoutMs?: number;
  bashMinTimeoutMs?: number;
};

export type ToolExecutionHooks = {
  signal?: AbortSignal;
  writeFile?: EditorFileWriter;
  onProcessStart?: (processId: string | number, command: string) => void;
  onProcessExit?: (processId: string | number) => void;
  onProcessStdout?: (processId: string | number, chunk: string) => void;
  onProcessTimeoutControl?: (processId: string | number, control: ProcessTimeoutControl | null) => void;
  onBackgroundProcessComplete?: (completion: BackgroundProcessCompletion) => void;
  onBeforeFileMutation?: (filePath: string) => void;
  onAfterFileMutation?: (filePath: string) => void;
  onPluginRateLimitExceeded?: (tool: PluginRateLimitedTool) => void;
  onSpawnSubagent?: (toolCallId: string, task: SubagentTask) => SubagentLink;
  onLoadSkill?: (skillName: string) => Promise<ToolExecutionResult>;
  shouldStop?: () => boolean;
};

export type BackgroundProcessCompletion = {
  taskId: string;
  processId: number;
  command: string;
  outputPath: string;
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  error?: string;
  cwd: string | null;
  shellPath: string;
  startedAtMs: number;
  completedAtMs: number;
};

export type ProcessTimeoutInfo = {
  timeoutMs: number;
  startedAtMs: number;
  deadlineAtMs: number;
  timedOut: boolean;
};

export type ProcessTimeoutControl = {
  getInfo: () => ProcessTimeoutInfo;
  setTimeoutMs: (timeoutMs: number) => ProcessTimeoutInfo;
};

export type ToolExecutionResult = {
  ok: boolean;
  name: string;
  output?: string;
  error?: string;
  metadata?: Record<string, unknown>;
  awaitUserResponse?: boolean;
  followUpMessages?: ToolExecutionFollowUpMessage[];
};

export type ToolExecutionFollowUpMessage = {
  role: "system" | "user";
  content: string;
  contentParams?: unknown | null;
  visible?: boolean;
};

export type ToolHandler = (
  args: Record<string, unknown>,
  context: ToolExecutionContext
) => Promise<ToolExecutionResult>;

export type ToolCallExecution = {
  toolCallId: string;
  content: string;
  result: ToolExecutionResult;
};
