import {
  SessionManager,
  createOpenAIClientFactory,
  resolveCurrentSettings,
  type AskPermissionRequest,
  type AskPermissionScope,
  type PermissionSettings,
  type SessionManagerOptions,
  type SessionMessage,
} from "@vegamo/deepcode-core";
import { buildExecPrompt, type ExecInputStream } from "./exec-input";
import { resolveClaudeMemMcpServers } from "./common/cli-config";
import { writeStderrLine, writeStdoutLine } from "./utils/stdio-helpers";
import { formatSessionMessageJson } from "./session-message-json";

type ExecSessionManager = Pick<
  SessionManager,
  | "dispose"
  | "getActiveSessionId"
  | "getSession"
  | "forkSession"
  | "handleUserPrompt"
  | "initMcpServers"
  | "interruptActiveSession"
  | "listAgentTree"
  | "setActiveSessionId"
  | "waitForAgentTreeIdle"
>;

interface SignalTarget {
  on(event: "SIGINT", listener: () => void): unknown;
  off(event: "SIGINT", listener: () => void): unknown;
}

export interface ExecRunnerOptions {
  prompt: string;
  projectRoot: string;
  settingsFile?: string;
  sessionId?: string;
  json?: boolean;
  resumeSessionId?: string;
  forkSessionId?: string;
  input?: ExecInputStream;
}

export interface ExecRunnerDependencies {
  buildPrompt: typeof buildExecPrompt;
  createSessionManager: (options: SessionManagerOptions) => ExecSessionManager;
  resolveSettings: typeof resolveCurrentSettings;
  signalTarget: SignalTarget;
  writeStdoutLine: (message: string) => void;
  writeStderrLine: (message: string) => void;
}

const defaultDependencies: ExecRunnerDependencies = {
  buildPrompt: buildExecPrompt,
  createSessionManager: (options) => new SessionManager(options),
  resolveSettings: resolveCurrentSettings,
  signalTarget: process,
  writeStdoutLine,
  writeStderrLine,
};

/** Run a prompt and its delegated tasks without mounting Ink or requiring a TTY. */
export async function runExecMode(
  options: ExecRunnerOptions,
  dependencies: Partial<ExecRunnerDependencies> = {}
): Promise<number> {
  const deps = { ...defaultDependencies, ...dependencies };
  let manager: ExecSessionManager | null = null;
  let interrupted = false;
  const result: { message?: SessionMessage } = {};

  const handleSigint = (): void => {
    interrupted = true;
    manager?.interruptActiveSession();
  };

  deps.signalTarget.on("SIGINT", handleSigint);
  try {
    const targetId = options.resumeSessionId ?? options.forkSessionId;
    manager = deps.createSessionManager({
      projectRoot: options.projectRoot,
      createOpenAIClient: createOpenAIClientFactory(options.projectRoot, options.settingsFile),
      getResolvedSettings: () => deps.resolveSettings(options.projectRoot, options.settingsFile),
      getResolvedSettingsForRoot: (root) => deps.resolveSettings(root, options.settingsFile),
      createOpenAIClientForRoot: (root) => createOpenAIClientFactory(root, options.settingsFile),
      renderMarkdown: (text) => text,
      nonInteractive: true,
      onAssistantMessage: (message, shouldConnect) => {
        // Ignore transient notices and tool messages; retain model responses.
        if (shouldConnect && message.role === "assistant" && message.sessionId === manager?.getActiveSessionId()) {
          result.message = message;
        }
      },
    });

    const target = targetId ? manager.getSession(targetId) : undefined;
    const settings = deps.resolveSettings(
      target?.workingDirectory ?? target?.worktreePath ?? options.projectRoot,
      options.settingsFile
    );
    if (target && targetId) manager.setActiveSessionId(targetId);
    await manager.initMcpServers(resolveClaudeMemMcpServers(settings.mcpServers));
    if (interrupted) {
      return 130;
    }

    if (options.resumeSessionId) {
      if (!manager.getSession(options.resumeSessionId)) {
        deps.writeStderrLine(`No saved session found with ID "${options.resumeSessionId}".`);
        return 1;
      }
    }
    if (options.forkSessionId) {
      if (!manager.getSession(options.forkSessionId)) {
        deps.writeStderrLine(`No saved session found with ID "${options.forkSessionId}".`);
        return 1;
      }
    }

    const prompt = await deps.buildPrompt(options.prompt, options.input ?? process.stdin);
    if (interrupted) {
      return 130;
    }

    if (options.forkSessionId) {
      manager.setActiveSessionId(manager.forkSession(options.forkSessionId));
    }

    await manager.handleUserPrompt({ text: prompt }, { sessionId: options.sessionId });
    const sessionId = manager.getActiveSessionId();
    if (sessionId) await manager.waitForAgentTreeIdle(sessionId);
    const session = sessionId ? manager.getSession(sessionId) : null;

    if (interrupted || session?.status === "interrupted") {
      if (!interrupted) {
        deps.writeStderrLine("Execution was interrupted.");
      }
      return interrupted ? 130 : 1;
    }
    if (!session) {
      deps.writeStderrLine("Execution failed before a session was created.");
      return 1;
    }
    const waiting = manager
      .listAgentTree(session.id)
      .find((entry) => entry.status === "ask_permission" || entry.status === "waiting_for_user");
    if (waiting?.status === "ask_permission") {
      deps.writeStderrLine(formatPermissionConfirmationError(waiting.askPermissions, settings.permissions));
      return 1;
    }
    if (waiting?.status === "waiting_for_user") {
      deps.writeStderrLine("Execution requires user input, which is unavailable in --exec mode.");
      return 1;
    }
    if (session.status !== "completed") {
      deps.writeStderrLine(
        session.failReason ? `Execution failed: ${session.failReason}` : `Execution failed (${session.status}).`
      );
      return 1;
    }

    if (options.json) {
      if (!result.message || result.message.sessionId !== sessionId) {
        deps.writeStderrLine("Execution completed without a final assistant message.");
        return 1;
      }
      deps.writeStdoutLine(formatSessionMessageJson(result.message));
    } else {
      deps.writeStdoutLine(session.assistantReply ?? "");
    }
    return 0;
  } catch (error) {
    if (interrupted) {
      return 130;
    }
    const message = error instanceof Error ? error.message : String(error);
    deps.writeStderrLine(`deepcode: ${message}`);
    return 1;
  } finally {
    deps.signalTarget.off("SIGINT", handleSigint);
    manager?.dispose();
  }
}

export function formatPermissionConfirmationError(
  requests: AskPermissionRequest[] | undefined,
  settings: Required<PermissionSettings>
): string {
  const lines = ["Execution requires permission confirmation, which is unavailable in --exec mode."];
  if (!requests?.length) {
    lines.push("No permission request details were provided.");
  } else {
    lines.push(requests.length === 1 ? "Permission request:" : "Permission requests:");
    for (const request of requests) {
      lines.push(`- Tool: ${sanitizeDiagnosticValue(request.name) || "unknown"}`);
      const action = sanitizeDiagnosticValue(request.command);
      if (action) {
        lines.push(`  Action: ${action}`);
      }
      const description = sanitizeDiagnosticValue(request.description ?? "");
      if (description) {
        lines.push(`  Description: ${description}`);
      }
      const scopes = request.scopes.length > 0 ? request.scopes : (["unknown"] as const);
      lines.push("  Permissions:");
      for (const scope of scopes) {
        lines.push(`    - ${scope}: ${describePermissionScope(scope)}`);
        lines.push(`      Reason: ${describePermissionReason(scope, settings)}`);
      }
    }
  }
  lines.push(
    "Run interactively to approve the request. To allow it in --exec mode, remove the required scopes from permissions.ask and add them to permissions.allow as appropriate."
  );
  return lines.join("\n");
}

function describePermissionScope(scope: AskPermissionScope): string {
  switch (scope) {
    case "read-in-cwd":
      return "read files inside the workspace";
    case "read-in-tmp":
      return "read files inside system temporary directories";
    case "read-out-cwd":
      return "read files outside the workspace";
    case "write-in-cwd":
      return "write files inside the workspace";
    case "write-in-tmp":
      return "write files inside system temporary directories";
    case "write-out-cwd":
      return "write files outside the workspace";
    case "delete-in-cwd":
      return "delete files inside the workspace";
    case "delete-out-cwd":
      return "delete files outside the workspace";
    case "query-git-log":
      return "query Git history";
    case "mutate-git-log":
      return "change Git history";
    case "network":
      return "network access";
    case "mcp":
      return "MCP tool access";
    case "unknown":
      return "unclassified side effects";
  }
}

function describePermissionReason(scope: AskPermissionScope, settings: Required<PermissionSettings>): string {
  if (scope === "unknown") {
    return "the tool's side effects could not be classified safely.";
  }
  if (settings.ask.includes(scope)) {
    return `"${scope}" is configured in permissions.ask.`;
  }
  if (settings.defaultMode === "askAll" && !settings.allow.includes(scope)) {
    return `permissions.defaultMode is "askAll" and "${scope}" is not configured in permissions.allow.`;
  }
  return `"${scope}" requires confirmation for this tool call.`;
}

function sanitizeDiagnosticValue(value: string): string {
  const normalized = value
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 500 ? `${normalized.slice(0, 497)}...` : normalized;
}
