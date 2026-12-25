import { isBusyCommandAllowed } from "../core/slash-commands";
import { getCompletedProposedPlan } from "@vegamo/deepcode-core/common/plan-implementation";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useBoxMetrics, useStdout, useWindowSize, type DOMElement } from "ink";
import chalk from "chalk";
import { createOpenAIClientFactory } from "@vegamo/deepcode-core";
import type { PermissionSettingsEdit, PermissionSettingsChanges } from "@vegamo/deepcode-core";
import { type ReasoningSummaryMode, type ModelConfigSelection, type SettingsTarget } from "@vegamo/deepcode-core";
import { type PromptDraft, PromptInput, type PromptSubmission } from "./PromptInput";
import { MessageView, RawModeExitPrompt } from "../components";
import { SessionList } from "./SessionList";
import { WorktreeList } from "./WorktreeList";
import { type UndoRestoreMode, type QueueUndoTarget, UndoSelector } from "./UndoSelector";
import { StatusLine } from "../components/status-line";
import { buildLoadingText } from "../core/loading-text";
import { renderStreamingAnswer } from "../core/streaming-answer";
import { writeClipboardTextAsync } from "../core/clipboard";
import { findExpandedThinkingId } from "../core/thinking-state";
import { WelcomeScreen } from "./WelcomeScreen";
import { AskUserQuestionPrompt } from "./AskUserQuestionPrompt";
import { McpStatusList } from "./McpStatusList";
import { StatusPanel } from "./StatusPanel";
import { buildProcessOutputItems } from "../core/process-output";
import { ProcessStdoutView } from "./ProcessStdoutView";
import {
  type AskUserQuestionAnswers,
  findPendingAskUserQuestion,
  formatAskUserQuestionAnswers,
} from "../core/ask-user-question";
import { PermissionPrompt, type PermissionPromptResult } from "./PermissionPrompt";
import {
  PlanImplementationPrompt,
  getClearContextImplementationPrompt,
  getImplementationPrompt,
  type PlanImplementationChoice,
} from "./PlanImplementationPrompt";
import { buildExitSummaryText, buildPluginRateLimitHintText, buildResumeHintText } from "../exit-summary";
import { RawMode, useRawModeContext } from "../contexts";
import { renderMessageToStdout } from "../components/MessageView/utils";
import {
  buildPromptDraftFromSessionMessage,
  buildPromptHistory,
  buildStatusLine,
  buildSyntheticUserMessage,
  formatModelConfig,
  isCurrentSessionEmpty,
  renderRawModeMessages,
} from "../utils";
import {
  resolveCurrentSettings,
  writeModelConfigSelection,
  writeReasoningSummarySelection,
  writePermissionSettingsChanges,
} from "@vegamo/deepcode-core";
import { useStatusLine } from "../hooks";
import type { SessionInfo } from "../statusline";
import { isCollapsedThinking } from "../core/thinking-state";
import { ANSI_CLEAR_SCREEN } from "../constants";
import type {
  LlmStreamProgress,
  LlmRetryEvent,
  MessageMeta,
  SessionEntry,
  SessionMessage,
  SessionStatus,
  SkillInfo,
  UserPromptContent,
  QueuedMessage,
} from "@vegamo/deepcode-core";
import { SessionManager } from "@vegamo/deepcode-core";
import { writeStdoutLine } from "../../utils/stdio-helpers";
import { createTerminalTitle, terminalTitleState } from "../../utils/terminal-title";
import { writeRawMode } from "../../common/cli-config";
import { StaticMessageHistory } from "../components/StaticMessageHistory";
import { isSshSession } from "../../utils/ssh";

type View = "chat" | "session-list" | "agent-list" | "worktree-list" | "undo" | "mcp-status" | "status";

type AppProps = {
  projectRoot: string;
  apiKeySetup?: React.ReactElement | null;
  settingsFile?: string;
  initialPrompt?: string;
  resumeSessionId?: string | true;
  forkSessionId?: string;
  onRestart?: (root: string) => void;
};

function App({
  projectRoot: initialProjectRoot,
  apiKeySetup,
  settingsFile,
  initialPrompt,
  resumeSessionId,
  forkSessionId,
  onRestart,
}: AppProps): React.ReactElement {
  const { exit, waitUntilRenderFlush } = useApp();
  const { stdout, write } = useStdout();
  const terminalTitle = useMemo(() => createTerminalTitle(stdout), [stdout]);
  const { columns, rows } = useWindowSize();
  const controlsRef = useRef<DOMElement>(null);
  const controls = useBoxMetrics(controlsRef);
  const { mode, setMode } = useRawModeContext();
  const initialPromptSubmittedRef = useRef(false);
  const resumeSessionIdRef = useRef(false);
  const startupDoneRef = useRef(false);
  const processStdoutRef = useRef<Map<number, string>>(new Map());
  const rawModeRef = useRef<RawMode>(mode);
  const writeRef = useRef(write);
  const lastRenderedColumnsRef = useRef<number | null>(null);
  const messagesRef = useRef<SessionMessage[]>([]);
  const compactionControllerRef = useRef<AbortController | null>(null);
  const [view, setView] = useState<View>("chat");
  const [busy, setBusy] = useState(false);
  const [externalEditorRunning, setExternalEditorRunning] = useState(false);
  const externalEditorDraftRef = useRef<PromptDraft | null>(null);
  const [compacting, setCompacting] = useState(false);
  const [commandNotice, setCommandNotice] = useState<string | null>(null);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [messages, setMessages] = useState<SessionMessage[]>([]);
  const [truncatedSessionId, setTruncatedSessionId] = useState<string | null>(null);
  const [historyRenderRevision, setHistoryRenderRevision] = useState(0);
  const handleHistoryRendered = useCallback(() => setHistoryRenderRevision((value) => value + 1), []);
  const [sessions, setSessions] = useState<SessionEntry[]>([]);
  const agentDrafts = useRef(new Map<string, PromptDraft>());
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([]);
  const [editingQueue, setEditingQueue] = useState<{ sessionId: string; id: string } | null>(null);
  const savedQueueDraft = useRef<PromptDraft | null>(null);
  const [promptDraft, setPromptDraft] = useState<PromptDraft | null>(null);
  const [statusLine, setStatusLine] = useState<string>("");
  const [errorLine, setErrorLine] = useState<string | null>(null);
  const [streamProgress, setStreamProgress] = useState<LlmStreamProgress | null>(null);
  const [retryEvent, setRetryEvent] = useState<LlmRetryEvent | null>(null);
  const [runningProcesses, setRunningProcesses] = useState<SessionEntry["processes"]>(null);
  const [activeStatus, setActiveStatus] = useState<SessionStatus | null>(null);
  const [activeAskPermissions, setActiveAskPermissions] = useState<SessionEntry["askPermissions"]>(undefined);
  const [pendingPermissionReply, setPendingPermissionReply] = useState<{
    sessionId: string;
    result: PermissionPromptResult;
  } | null>(null);
  const [dismissedQuestionIds, setDismissedQuestionIds] = useState<Set<string>>(() => new Set());
  const [isExiting, setIsExiting] = useState(false);
  const [exitSummary, setExitSummary] = useState<{ showCommand: boolean; showSummary: boolean } | null>(null);
  const exitingRef = useRef(false);
  const [showWelcome, setShowWelcome] = useState(true);
  const [welcomeNonce, setWelcomeNonce] = useState(0);
  const [resolvedSettings, setResolvedSettings] = useState(() =>
    resolveCurrentSettings(initialProjectRoot, settingsFile)
  );
  const [nowTick, setNowTick] = useState(0);
  const [mcpStatuses, setMcpStatuses] = useState<ReturnType<typeof sessionManager.getMcpStatus>>([]);
  const [showProcessStdout, setShowProcessStdout] = useState(false);
  const [planMode, setPlanMode] = useState(false);
  const [pendingPlanImplementation, setPendingPlanImplementation] = useState<string | null>(null);

  rawModeRef.current = mode;
  messagesRef.current = messages;

  const clientFactory = useMemo(
    () => createOpenAIClientFactory(initialProjectRoot, settingsFile),
    [initialProjectRoot, settingsFile]
  );

  const sessionManager = useMemo(() => {
    return new SessionManager({
      projectRoot: initialProjectRoot,
      createOpenAIClient: clientFactory,
      createOpenAIClientForRoot: (root) => createOpenAIClientFactory(root, settingsFile),
      getResolvedSettings: () => resolveCurrentSettings(initialProjectRoot, settingsFile),
      getResolvedSettingsForRoot: (root) => resolveCurrentSettings(root, settingsFile),
      renderMarkdown: (text) => text,
      onAssistantMessage: (message: SessionMessage) => {
        if (message.sessionId !== sessionManager.getActiveSessionId()) return;
        if (message.role === "assistant") {
          setStreamProgress((prev) => (prev?.sessionId === message.sessionId && prev.streamingContent ? null : prev));
        }
        setMessages((prev) => (prev.some((item) => item.id === message.id) ? prev : [...prev, message]));
        if (rawModeRef.current === RawMode.Raw) {
          const rendered = renderMessageToStdout(message, rawModeRef.current);
          if (rendered) {
            writeStdoutLine("\n");
            writeStdoutLine(rendered + "\n\n");
          }
        }
      },
      onUserMessage: (message) => {
        if (message.sessionId !== sessionManager.getActiveSessionId()) return;
        setMessages((previous) =>
          previous.some((item) => item.id === message.id) ? previous : [...previous, message]
        );
        if (rawModeRef.current === RawMode.Raw) {
          const rendered = renderMessageToStdout(message, rawModeRef.current);
          if (rendered) writeStdoutLine("\n" + rendered + "\n\n");
        }
      },
      onSessionEntryUpdated: (entry) => {
        setSessions((previous) =>
          [...previous.filter((session) => session.id !== entry.id), entry].sort((a, b) =>
            b.updateTime.localeCompare(a.updateTime)
          )
        );
        if (sessionManager.getActiveSessionId() !== entry.id) return;
        setStatusLine(
          buildStatusLine(entry, resolveCurrentSettings(sessionManager.getWorkingDirectory(), settingsFile))
        );
        setRunningProcesses(entry.processes);
        setActiveStatus(entry.status);
        setActiveAskPermissions(entry.askPermissions);
      },
      onLlmStreamProgress: (progress) => {
        if (progress.sessionId && progress.sessionId !== sessionManager.getActiveSessionId()) return;
        setRetryEvent(null);
        setStreamProgress((prev) => {
          if (prev && prev.requestId !== progress.requestId && progress.phase !== "start") return prev;
          return progress.phase === "end" && !progress.streamingContent ? null : progress;
        });
      },
      onLlmRetry: (event) => {
        if (event.sessionId && event.sessionId !== sessionManager.getActiveSessionId()) return;
        setRetryEvent(event);
      },
      onMcpStatusChanged: () => {
        // 当 MCP 状态变更时，如果当前正在查看 MCP 状态页面，则更新显示
        setMcpStatuses(sessionManager.getMcpStatus());
      },
      onProcessStdout: (pid, chunk, sessionId) => {
        if (sessionId !== sessionManager.getActiveSessionId()) return;
        const buf = processStdoutRef.current;
        const current = buf.get(pid) ?? "";
        // Cap at 1 MB per process to avoid unbounded memory growth
        // on noisy or long-running commands like `yes` or verbose builds.
        const MAX_STDOUT_BUFFER = 1_000_000;
        if (current.length >= MAX_STDOUT_BUFFER) {
          return;
        }
        const text = typeof chunk === "string" ? chunk : String(chunk);
        const available = MAX_STDOUT_BUFFER - current.length;
        buf.set(pid, current + text.slice(0, available));
      },
    });
  }, [initialProjectRoot, settingsFile, clientFactory]);

  useEffect(
    () =>
      sessionManager.subscribeRuntime(() => {
        const id = sessionManager.getActiveSessionId();
        setQueuedMessages(id ? sessionManager.listQueuedMessages(id) : []);
        setBusy(Boolean(compactionControllerRef.current || (id && sessionManager.isSessionRunning(id))));
        if (id && !sessionManager.isSessionRunning(id)) {
          const entry = sessionManager.getSession(id);
          setPendingPlanImplementation(
            getCompletedProposedPlan(Boolean(entry?.planMode), entry?.status, entry?.assistantReply ?? null)
          );
        }
      }),
    [sessionManager]
  );

  const activeSessionId = sessionManager.getActiveSessionId();
  const activeAgent = sessions.find((session) => session.id === activeSessionId)?.subagent;
  const rootId = activeAgent?.rootSessionId ?? activeSessionId;
  const waitingAgent = sessions.find(
    (session) =>
      session.id !== activeSessionId &&
      session.subagent?.rootSessionId === rootId &&
      (session.status === "ask_permission" || session.status === "waiting_for_user")
  );
  const projectRoot = sessionManager.getWorkingDirectory();
  const missingWorktree = Boolean(activeSessionId && sessionManager.isWorktreeMissing(activeSessionId));
  const preparingPromptId = activeSessionId ? sessionManager.getPreparingPromptId(activeSessionId) : undefined;
  const queuedTargets = useMemo<QueueUndoTarget[]>(
    () =>
      queuedMessages
        .filter((message) => message.sessionId === activeSessionId)
        .map((queued, index) => ({
          queued,
          index,
          canRestoreCode: false,
          message: {
            id: queued.id,
            sessionId: queued.sessionId,
            role: "user",
            content:
              queued.content.text ||
              (queued.content.skills?.length
                ? `Use skills: ${queued.content.skills.map((skill) => skill.name).join(", ")}`
                : "") ||
              (queued.content.imageUrls?.length ? "[Image]" : ""),
            contentParams: queued.content.imageUrls?.map((url) => ({ type: "image_url", image_url: { url } })) ?? null,
            messageParams: null,
            compacted: false,
            visible: true,
            createTime: queued.submittedAt,
            updateTime: queued.submittedAt,
            meta: { userPrompt: queued.content },
          },
        })),
    [activeSessionId, queuedMessages]
  );
  const undoTargets = useMemo<QueueUndoTarget[]>(() => {
    if (view !== "undo" || !activeSessionId) return [];
    const history = sessionManager.listUndoTargets(activeSessionId);
    return [...history, ...queuedTargets];
  }, [view, activeSessionId, queuedTargets, sessionManager]);

  useEffect(() => {
    processStdoutRef.current.clear();
  }, [activeSessionId]);
  useEffect(() => {
    if (editingQueue && editingQueue.sessionId !== activeSessionId) {
      sessionManager.finishQueuedMessageEdit(editingQueue.sessionId, editingQueue.id);
      setEditingQueue(null);
      savedQueueDraft.current = null;
    }
  }, [activeSessionId, editingQueue, sessionManager]);
  const processOutputItems = useMemo(
    () =>
      buildProcessOutputItems(
        showProcessStdout && activeSessionId ? sessionManager.listSessionMessages(activeSessionId) : messages,
        runningProcesses
      ),
    [showProcessStdout, activeSessionId, sessionManager, messages, runningProcesses]
  );
  useEffect(() => {
    const entry = activeSessionId ? sessionManager.getSession(activeSessionId) : null;
    terminalTitle.set(entry?.summary || "Deep Code", terminalTitleState(entry?.status));
  }, [activeSessionId, sessionManager, sessions, terminalTitle]);

  useEffect(() => () => terminalTitle.clear(), [terminalTitle]);

  /**
   * Navigate to a sub-view.
   */
  const navigateToSubView = useCallback((targetView: View) => {
    setShowWelcome(false);
    setView(targetView);
  }, []);

  /**
   * Reset the static view to the welcome screen.
   */
  const resetStaticView = useCallback(
    (loadedMessages: SessionMessage[], options?: { clearScreen?: boolean }): Promise<void> => {
      if (options?.clearScreen) {
        stdout.write(ANSI_CLEAR_SCREEN);
      }
      setMessages([]);
      setWelcomeNonce((n) => n + 1);
      navigateToSubView("chat");
      return new Promise<void>((resolve) => {
        setTimeout(() => {
          // An agent may continue to emit messages while its history is being restored.
          setMessages((incoming) => {
            if (!incoming.length) return loadedMessages;
            const ids = new Set(loadedMessages.map((message) => message.id));
            return [...loadedMessages, ...incoming.filter((message) => !ids.has(message.id))];
          });
          setShowWelcome(true);
          resolve();
        }, 0);
      });
    },
    [navigateToSubView, stdout]
  );

  useEffect(() => {
    if (!busy) {
      return;
    }
    const id = setInterval(() => setNowTick((tick) => tick + 1), 500);
    return () => clearInterval(id);
  }, [busy]);

  const loadVisibleMessages = useCallback(
    (sessionId: string): SessionMessage[] => {
      const pageBytes = (isSshSession() ? 5 : 50) * 1024 * 1024;
      const page = sessionManager.readSessionHistoryPage(sessionId, undefined, pageBytes);
      setTruncatedSessionId(page?.cursor ? sessionId : null);
      return page?.messages.filter((message) => message.visible) ?? [];
    },
    [sessionManager]
  );

  const refreshSessionsList = useCallback((): void => {
    setSessions(sessionManager.listSessions());
  }, [sessionManager]);

  const refreshSkills = useCallback(
    async (sessionId?: string): Promise<void> => {
      try {
        const target = sessionId ?? sessionManager.getActiveSessionId();
        const list = await sessionManager.listSkills(target ?? undefined);
        if (target === sessionManager.getActiveSessionId()) setSkills(list);
      } catch {
        // ignore
      }
    },
    [sessionManager]
  );

  /**
   * Reset the app to the welcome screen.
   */
  const resetToWelcome = useCallback(async () => {
    writeRef.current(ANSI_CLEAR_SCREEN);
    sessionManager.setActiveSessionId(null);
    setStatusLine("");
    setErrorLine(null);
    setCommandNotice(null);
    setRunningProcesses(null);
    setActiveStatus(null);
    setActiveAskPermissions(undefined);
    setPendingPermissionReply(null);
    setPlanMode(false);
    setPendingPlanImplementation(null);
    setDismissedQuestionIds(new Set());
    await resetStaticView([]);
    await refreshSkills();
  }, [sessionManager, resetStaticView, refreshSkills]);

  /**
   * Refresh the list of sessions.
   */
  useEffect(() => {
    refreshSessionsList();
    void refreshSkills();
  }, [refreshSessionsList, refreshSkills]);

  // Eagerly create the OpenAI client after setup so the TCP+TLS connection
  // warmup (fire-and-forget inside createOpenAIClient) starts before the
  // user sends their first prompt.
  useEffect(() => {
    if (apiKeySetup) return;
    try {
      clientFactory();
    } catch (error) {
      setErrorLine(error instanceof Error ? error.message : String(error));
    }
  }, [apiKeySetup, clientFactory]);

  /**
   * Initialize MCP servers.
   */
  useLayoutEffect(() => {
    if (apiKeySetup) return;
    const settings = resolveCurrentSettings(projectRoot, settingsFile);
    setResolvedSettings(settings);
    if (!missingWorktree) void sessionManager.initMcpServers(settings.mcpServers);
  }, [apiKeySetup, projectRoot, settingsFile, sessionManager, missingWorktree]);

  /**
   * Dispose the session manager on unmount.
   */
  useEffect(() => {
    return () => {
      compactionControllerRef.current?.abort();
      compactionControllerRef.current = null;
      try {
        sessionManager.dispose();
      } catch {
        // Cleanup errors must not prevent Ink from restoring the terminal.
      }
    };
  }, [sessionManager]);

  writeRef.current = write;
  const handleExit = useCallback(
    async ({ showCommand, showSummary }: { showCommand: boolean; showSummary: boolean }) => {
      if (exitingRef.current) return;
      exitingRef.current = true;
      setIsExiting(true);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        compactionControllerRef.current?.abort();
        compactionControllerRef.current = null;
        const sessionId = sessionManager.getActiveSessionId();
        if (sessionId && sessionManager.isSessionRunning(sessionId)) {
          const deadline = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 5_000);
          });
          sessionManager.interruptSession(sessionId);
          await Promise.race([sessionManager.waitForSessionIdle(sessionId), deadline]);
        }
      } catch {
        // Exit even when interruption or session cleanup fails.
      } finally {
        clearTimeout(timer);
      }
      setExitSummary({ showCommand, showSummary });
    },
    [sessionManager]
  );

  useEffect(() => {
    if (!exitSummary) return;
    const { showCommand, showSummary } = exitSummary;
    void (async () => {
      try {
        // Remove the transient notice before writing permanent output outside Ink.
        await waitUntilRenderFlush();
        const activeSessionId = sessionManager.getActiveSessionId();
        const session = activeSessionId ? sessionManager.getSession(activeSessionId) : null;
        const resumeHint = buildResumeHintText(activeSessionId ?? undefined);
        const rateLimitHint = buildPluginRateLimitHintText(session);

        writeStdoutLine("\n");
        if (showCommand) {
          writeStdoutLine(chalk.rgb(34, 154, 195)(" > /exit "));
          writeStdoutLine("\n");
        }
        if (showSummary) {
          const summary = buildExitSummaryText({ session, sessionId: activeSessionId ?? undefined });
          writeStdoutLine(summary);
          writeStdoutLine("\n");
        }
        if (resumeHint) {
          writeStdoutLine(resumeHint);
          if (rateLimitHint) {
            writeStdoutLine(rateLimitHint);
          }
          writeStdoutLine("\n");
        }
      } catch {
        // Printing the summary is best effort during shutdown.
      }
      try {
        sessionManager.dispose();
      } catch {
        // Remaining handles are closed when the CLI process exits.
      } finally {
        exit();
      }
    })();
  }, [exitSummary, exit, sessionManager, waitUntilRenderFlush]);

  const handlePrompt = useCallback(
    async (submission: PromptSubmission) => {
      if (
        (busy ||
          (sessionManager.getActiveSessionId() &&
            sessionManager.isSessionRunning(sessionManager.getActiveSessionId()!))) &&
        submission.command &&
        !isBusyCommandAllowed(submission.command)
      )
        return;
      if (submission.command === "exit") {
        await handleExit({ showCommand: true, showSummary: true });
        return;
      }
      setCommandNotice(null);
      if (
        missingWorktree &&
        !["copy", "new", "resume", "subagents", "worktree", "status"].includes(submission.command ?? "")
      ) {
        setErrorLine("Cannot run commands in a missing worktree.");
        return;
      }
      if (submission.command === "copy") {
        setErrorLine(null);
        const sessionId = sessionManager.getActiveSessionId();
        const lastAssistant = sessionId
          ? [...sessionManager.listSessionMessages(sessionId)].reverse().find((message) => message.role === "assistant")
          : undefined;
        if (!lastAssistant) {
          return "No assistant messages to copy yet.";
        }
        if (lastAssistant.meta?.asThinking || !lastAssistant.content?.trim()) {
          return "No text to copy from the last assistant message.";
        }
        try {
          const success = await writeClipboardTextAsync(lastAssistant.content);
          return success ? "Copied to clipboard" : "Failed to copy";
        } catch {
          return "Failed to copy";
        }
      }
      if (submission.command === "compact") {
        if (busy) return;
        setErrorLine(null);
        const sessionId = sessionManager.getActiveSessionId();
        if (!sessionId || !sessionManager.getSession(sessionId)) {
          setCommandNotice("No active conversation to compact.");
          return;
        }
        const controller = new AbortController();
        compactionControllerRef.current = controller;
        setBusy(true);
        setCompacting(true);
        setStreamProgress(null);
        setRetryEvent(null);
        try {
          const changed = await sessionManager.compactSession(sessionId, controller.signal);
          if (compactionControllerRef.current !== controller) return;
          const session = sessionManager.getSession(sessionId);
          setStatusLine(session ? buildStatusLine(session, resolveCurrentSettings(projectRoot, settingsFile)) : "");
          refreshSessionsList();
          if (!changed) setCommandNotice("Conversation was not compacted.");
        } catch (error) {
          if (compactionControllerRef.current !== controller) return;
          if (controller.signal.aborted) {
            setCommandNotice("Compaction cancelled.");
          } else {
            setErrorLine(error instanceof Error ? error.message : String(error));
          }
        } finally {
          if (compactionControllerRef.current === controller) {
            compactionControllerRef.current = null;
            setCompacting(false);
            setBusy(sessionManager.isSessionRunning(sessionId));
            setStreamProgress(null);
            setRetryEvent(null);
          }
        }
        return;
      }
      if (submission.command === "new") {
        const root = missingWorktree ? sessionManager.getSourceRoot() : projectRoot;
        if (onRestart) {
          onRestart(root);
        } else {
          await resetToWelcome();
          refreshSessionsList();
        }
        return;
      }
      if (submission.command === "subagents") {
        const id = sessionManager.getActiveSessionId();
        if (!id || !sessionManager.getSession(id)) {
          setCommandNotice("No active conversation.");
          return;
        }
        if (compactionControllerRef.current) {
          setCommandNotice("Wait for compaction to finish before switching agents.");
          return;
        }
        setPromptDraft(submission.savedDraft ?? null);
        setErrorLine(null);
        refreshSessionsList();
        navigateToSubView("agent-list");
        return;
      }
      if (submission.command === "resume" || submission.command === "worktree") {
        setErrorLine(null);
        refreshSessionsList();
        navigateToSubView(submission.command === "worktree" ? "worktree-list" : "session-list");
        return;
      }
      if (submission.command === "fork") {
        const sourceSessionId = sessionManager.getActiveSessionId();
        if (!sourceSessionId) {
          setErrorLine("No active session to fork.");
          return;
        }
        try {
          const sessionId = sessionManager.forkSession(sourceSessionId);
          sessionManager.setActiveSessionId(sessionId);
          await resetStaticView(loadVisibleMessages(sessionId), { clearScreen: true });
          const session = sessionManager.getSession(sessionId);
          setStatusLine(session ? buildStatusLine(session, resolveCurrentSettings(projectRoot, settingsFile)) : "");
          setRunningProcesses(null);
          setActiveStatus(session?.status ?? null);
          setActiveAskPermissions(undefined);
          setPlanMode(session?.planMode === true);
          setPendingPlanImplementation(null);
          setPendingPermissionReply(null);
          setErrorLine(null);
          refreshSessionsList();
          await refreshSkills(sessionId);
        } catch (error) {
          setErrorLine(error instanceof Error ? error.message : String(error));
        }
        return;
      }
      if (submission.command === "continue" && isCurrentSessionEmpty(sessionManager)) {
        refreshSessionsList();
        navigateToSubView("session-list");
        return;
      }
      if (submission.command === "undo") {
        const activeSessionId = sessionManager.getActiveSessionId();
        if (!activeSessionId) {
          setErrorLine("No active session to undo.");
          return;
        }
        if (editingQueue) {
          sessionManager.finishQueuedMessageEdit(editingQueue.sessionId, editingQueue.id);
          setEditingQueue(null);
        }
        savedQueueDraft.current = submission.savedDraft ?? null;
        navigateToSubView("undo");
        return;
      }
      if (submission.command === "mcp") {
        setPromptDraft(submission.savedDraft ?? null);
        setMcpStatuses(sessionManager.getMcpStatus());
        navigateToSubView("mcp-status");
        return;
      }
      if (submission.command === "status") {
        setPromptDraft(submission.savedDraft ?? null);
        setErrorLine(null);
        setView("status");
        return;
      }

      const activeSessionId = sessionManager.getActiveSessionId();
      const permissionReply =
        pendingPermissionReply?.sessionId === activeSessionId ? pendingPermissionReply.result : null;
      const { permissions, alwaysAllows, sessionAllows } = permissionReply ?? submission;
      const prompt: UserPromptContent = {
        text: submission.text,
        imageUrls: submission.imageUrls,
        skills:
          submission.selectedSkills && submission.selectedSkills.length > 0 ? submission.selectedSkills : undefined,
        permissions,
        alwaysAllows,
        sessionAllows,
        planMode: submission.planMode ?? planMode,
        isAnswers: submission.isAnswers,
      };

      if (editingQueue && !submission.command) {
        const changed = sessionManager.finishQueuedMessageEdit(editingQueue.sessionId, editingQueue.id, {
          text: prompt.text,
          imageUrls: prompt.imageUrls,
          skills: prompt.skills,
          planMode: prompt.planMode,
        });
        setEditingQueue(null);
        setPromptDraft(savedQueueDraft.current ? { ...savedQueueDraft.current, nonce: Date.now() } : null);
        if (savedQueueDraft.current?.planMode !== undefined) setPlanMode(savedQueueDraft.current.planMode);
        savedQueueDraft.current = null;
        if (!changed) setErrorLine("This message is no longer pending.");
        return;
      }
      if (
        activeSessionId &&
        (busy || sessionManager.isSessionRunning(activeSessionId)) &&
        !submission.command &&
        !submission.isAnswers &&
        !permissionReply
      ) {
        sessionManager.enqueuePrompt(activeSessionId, prompt);
        setErrorLine(null);
        return;
      }

      const trimmedText = (submission.text ?? "").trim();
      const selectedSkillNames = submission.selectedSkills?.map((skill) => skill.name).filter(Boolean) ?? [];
      const userDisplayContent =
        trimmedText ||
        (selectedSkillNames.length > 0 ? `Use skills: ${selectedSkillNames.join(", ")}` : "") ||
        (submission.imageUrls.length > 0 ? "[Image]" : "");

      if (userDisplayContent && submission.command !== "continue" && (submission.isAnswers || permissionReply)) {
        setMessages((prev) => [
          ...prev,
          buildSyntheticUserMessage(
            userDisplayContent,
            submission.imageUrls.length,
            submission.isAnswers ? { isAnswers: true } : undefined
          ),
        ]);
      }

      setBusy(true);
      setErrorLine(null);
      setRetryEvent(null);
      const activeProcesses = activeSessionId ? (sessionManager.getSession(activeSessionId)?.processes ?? null) : null;
      setRunningProcesses(activeProcesses);
      setShowProcessStdout(false);
      if (!activeProcesses || activeProcesses.size === 0) {
        processStdoutRef.current.clear();
      }
      // A new session gets its ID synchronously when the prompt starts.
      let submittedId = activeSessionId;
      try {
        const completion = sessionManager.handleUserPrompt(prompt);
        submittedId = sessionManager.getActiveSessionId();
        await completion;
        if (submittedId !== sessionManager.getActiveSessionId()) return;
        if (permissionReply) {
          setPendingPermissionReply(null);
        }
        await refreshSkills();
        if (submittedId !== sessionManager.getActiveSessionId()) return;
        refreshSessionsList();
        const completedSession = sessionManager.getSession(sessionManager.getActiveSessionId() ?? "");
        const proposedPlan = getCompletedProposedPlan(
          completedSession?.planMode === true,
          completedSession?.status,
          completedSession?.assistantReply ?? null
        );
        setPendingPlanImplementation(proposedPlan);
      } catch (error) {
        if (submittedId !== sessionManager.getActiveSessionId()) return;
        const message = error instanceof Error ? error.message : String(error);
        setErrorLine(message);
      } finally {
        const id = sessionManager.getActiveSessionId();
        if (id === submittedId) {
          setBusy(Boolean(id && sessionManager.isSessionRunning(id)));
          setStreamProgress(null);
          setRetryEvent(null);
          setRunningProcesses(id ? (sessionManager.getSession(id)?.processes ?? null) : null);
        }
      }
    },
    [
      busy,
      editingQueue,
      sessionManager,
      pendingPermissionReply,
      handleExit,
      missingWorktree,
      onRestart,
      refreshSkills,
      refreshSessionsList,
      loadVisibleMessages,
      navigateToSubView,
      resetToWelcome,
      resetStaticView,
      planMode,
      projectRoot,
      settingsFile,
    ]
  );

  const restoreQueuedPrompt = useCallback(({ content }: QueuedMessage) => {
    setPromptDraft({
      nonce: Date.now(),
      text: content.text ?? "",
      imageUrls: content.imageUrls ?? [],
      selectedSkills: content.skills,
      planMode: content.planMode,
    });
    setPlanMode(Boolean(content.planMode));
  }, []);

  const handleInterrupt = useCallback(
    (canRestorePrompt: boolean) => {
      if (compactionControllerRef.current) {
        compactionControllerRef.current.abort();
        return;
      }
      // Interrupting pauses the queue and clears the preparing prompt ID.
      const sessionId = sessionManager.getActiveSessionId();
      const id = canRestorePrompt && sessionId ? sessionManager.getPreparingPromptId(sessionId) : undefined;
      const queued =
        sessionId && id ? sessionManager.listQueuedMessages(sessionId).find((item) => item.id === id) : undefined;
      sessionManager.interruptActiveSession();
      if (queued && sessionManager.removeQueuedMessage(queued.sessionId, queued.id)) {
        restoreQueuedPrompt(queued);
      }
    },
    [sessionManager, restoreQueuedPrompt]
  );

  const handleToggleProcessStdout = useCallback(() => {
    setShowProcessStdout(true);
  }, []);

  const handleDismissProcessStdout = useCallback(() => {
    setShowProcessStdout(false);
  }, []);

  const handleAdjustBashTimeout = useCallback(
    (deltaMs: number, processId: string) => sessionManager.adjustActiveBashTimeout(deltaMs, processId),
    [sessionManager]
  );

  const handlePermissionSettingsChange = useCallback(
    (target: PermissionSettingsEdit["target"], changes: PermissionSettingsChanges): string => {
      if (missingWorktree && target === "project") return "Worktree missing. Settings unchanged.";
      const { changed } = writePermissionSettingsChanges(target, changes, projectRoot);
      setResolvedSettings(resolveCurrentSettings(projectRoot, settingsFile));
      return changed
        ? `Permissions saved (${target === "project" ? "This Project" : "All Projects"})`
        : "Permissions unchanged";
    },
    [missingWorktree, projectRoot, settingsFile]
  );

  const handleReasoningSummaryChange = useCallback(
    (selection: ReasoningSummaryMode, target: SettingsTarget): string => {
      if (missingWorktree && target === "project") return "Worktree missing. Settings unchanged.";
      const { changed } = writeReasoningSummarySelection(selection, projectRoot, target);
      setResolvedSettings(resolveCurrentSettings(projectRoot, settingsFile));
      return changed
        ? `Experimental settings saved (${target === "project" ? "This Project" : "All Projects"})`
        : "Experimental settings unchanged";
    },
    [missingWorktree, projectRoot, settingsFile]
  );

  const handleModelConfigChange = useCallback(
    (selection: ModelConfigSelection, target: SettingsTarget): string => {
      if (missingWorktree && target === "project") return "Worktree missing. Settings unchanged.";
      const current = resolveCurrentSettings(projectRoot, settingsFile);
      const { changed } = writeModelConfigSelection(selection, current, projectRoot, target);
      const next = resolveCurrentSettings(projectRoot, settingsFile);
      setResolvedSettings(next);

      if (!changed) {
        return "Model settings unchanged";
      }
      if (formatModelConfig(current) === formatModelConfig(next)) {
        return `Model settings saved (${target === "project" ? "This Project" : "All Projects"})`;
      }

      const activeSessionId = sessionManager.getActiveSessionId();
      const meta: MessageMeta = {
        isModelChange: true,
      };
      const content = `/model\n└ Set model to ${next.model} (${next.thinkingEnabled ? next.reasoningEffort : "no thinking"})`;

      if (activeSessionId) {
        sessionManager.addSessionSystemMessage(activeSessionId, content, true, meta);
        const activeSession = sessionManager.getSession(activeSessionId);
        setStatusLine(activeSession ? buildStatusLine(activeSession, next) : "");
      } else {
        const now = new Date().toISOString();
        setMessages((prev) => [
          ...prev,
          {
            id: crypto.randomUUID(),
            sessionId: "local",
            role: "system" as const,
            content,
            contentParams: null,
            messageParams: null,
            compacted: false,
            visible: true,
            createTime: now,
            updateTime: now,
            meta,
          },
        ]);
      }

      return `Model settings updated: ${formatModelConfig(current)} → ${formatModelConfig(next)}`;
    },
    [missingWorktree, projectRoot, settingsFile, sessionManager]
  );

  const handleSubmit = useCallback(
    (submission: PromptSubmission) => {
      return handlePrompt(submission);
    },
    [handlePrompt]
  );

  const handlePlanImplementationChoice = useCallback(
    (choice: PlanImplementationChoice) => {
      const proposedPlan = pendingPlanImplementation;
      setPendingPlanImplementation(null);
      if (choice === "stay") {
        return;
      }
      setPlanMode(false);
      if (choice === "clear-context" && proposedPlan) {
        void resetToWelcome().then(() => {
          handleSubmit({
            text: getClearContextImplementationPrompt(proposedPlan),
            imageUrls: [],
            planMode: false,
          });
        });
        return;
      }
      if (choice === "implement" && proposedPlan) {
        handleSubmit({
          text: getImplementationPrompt(proposedPlan),
          imageUrls: [],
          planMode: false,
        });
      }
    },
    [handleSubmit, pendingPlanImplementation, resetToWelcome]
  );

  const handleExitShortcut = useCallback(() => {
    void handleExit({ showCommand: false, showSummary: false });
  }, [handleExit]);

  const reloadActiveSessionView = useCallback(
    (sessionId: string): void => {
      resetStaticView(loadVisibleMessages(sessionId), { clearScreen: true });
    },
    [resetStaticView, loadVisibleMessages]
  );

  const handleSelectSession = useCallback(
    async (sessionId: string) => {
      setCommandNotice(null);
      setErrorLine(null);
      setStreamProgress(null);
      setRetryEvent(null);
      setShowProcessStdout(false);
      externalEditorDraftRef.current = null;
      const draft = agentDrafts.current.get(sessionId);
      setPromptDraft(draft ?? null);
      agentDrafts.current.delete(sessionId);
      sessionManager.setActiveSessionId(sessionId);
      // Replace Static and its replay resources before restoring the selected history.
      const restored = resetStaticView(loadVisibleMessages(sessionId), { clearScreen: true });
      const session = sessionManager.getSession(sessionId);
      setStatusLine(
        session
          ? buildStatusLine(session, resolveCurrentSettings(sessionManager.getWorkingDirectory(), settingsFile))
          : ""
      );
      setRunningProcesses(session?.processes ?? null);
      setActiveStatus(session?.status ?? null);
      setActiveAskPermissions(session?.askPermissions);
      setPlanMode(draft?.planMode ?? session?.planMode === true);
      setPendingPlanImplementation(null);
      if (pendingPermissionReply && pendingPermissionReply.sessionId !== sessionId) {
        setPendingPermissionReply(null);
      }
      await Promise.all([restored, refreshSkills(sessionId)]);
    },
    [sessionManager, loadVisibleMessages, resetStaticView, pendingPermissionReply, settingsFile, refreshSkills]
  );

  /**
   * Coordinated startup effect: handle --resume and --prompt together.
   * When both are present, resume the session first, then submit the prompt.
   */
  useEffect(() => {
    if (apiKeySetup || startupDoneRef.current) {
      return;
    }
    startupDoneRef.current = true;

    async function run() {
      try {
        // Step 1: Resume or fork a session if requested
        if (forkSessionId) {
          const sessionId = sessionManager.forkSession(forkSessionId);
          await handleSelectSession(sessionId);
        } else if (resumeSessionId) {
          resumeSessionIdRef.current = true;
          if (resumeSessionId === true) {
            // Bare --resume — show session picker; prompt makes no sense here
            refreshSessionsList();
            navigateToSubView("session-list");
            return;
          }
          await handleSelectSession(resumeSessionId);
        }

        // Step 2: Submit prompt if provided
        if (initialPrompt && initialPrompt.trim()) {
          initialPromptSubmittedRef.current = true;
          handleSubmit({
            text: initialPrompt,
            imageUrls: [],
            selectedSkills: undefined,
          });
        }
      } catch (error) {
        setErrorLine(error instanceof Error ? error.message : String(error));
      }
    }

    void run();
  }, [
    apiKeySetup,
    forkSessionId,
    handleSubmit,
    handleSelectSession,
    initialPrompt,
    navigateToSubView,
    refreshSessionsList,
    resumeSessionId,
    sessionManager,
  ]);

  const handleDeleteSession = useCallback(
    async (id: string): Promise<void> => {
      const active = sessionManager.getActiveSessionId();
      const isActiveSession = active && sessionManager.getRootSessionId(active) === id;
      const tree = sessionManager.listAgentTree(id);
      try {
        if (!sessionManager.deleteSession(id)) {
          setErrorLine("Failed to delete session.");
          return;
        }
      } catch (error) {
        setErrorLine(error instanceof Error ? error.message : String(error));
        return;
      }
      for (const session of tree) agentDrafts.current.delete(session.id);
      refreshSessionsList();

      if (isActiveSession) {
        await resetToWelcome();
      }
    },
    [sessionManager, refreshSessionsList, resetToWelcome]
  );

  const handlePromptDraftApplied = useCallback((nonce: number) => {
    if (externalEditorDraftRef.current?.nonce === nonce) externalEditorDraftRef.current = null;
    // Consume the draft so remounting PromptInput cannot restore it again.
    setPromptDraft((draft) => (draft?.nonce === nonce ? null : draft));
  }, []);

  const handleUndoRestore = useCallback(
    async (target: QueueUndoTarget, restoreMode: UndoRestoreMode): Promise<void> => {
      const sessionId = sessionManager.getActiveSessionId();
      if (!sessionId) {
        setErrorLine("No active session to undo.");
        setView("chat");
        setShowWelcome(true);
        return;
      }

      if (target.queued) {
        if (restoreMode === "remove") {
          sessionManager.removeQueuedMessage(sessionId, target.message.id);
          setPromptDraft(savedQueueDraft.current);
          savedQueueDraft.current = null;
        } else if (restoreMode === "edit") {
          const queued = sessionManager.beginQueuedMessageEdit(sessionId, target.message.id);
          if (queued) {
            setEditingQueue({ sessionId, id: queued.id });
            restoreQueuedPrompt(queued);
          } else setErrorLine("This message is no longer pending.");
        }
        setView("chat");
        return;
      }
      if (sessionManager.isSessionRunning(sessionId)) return;
      const errors: string[] = [];
      if (restoreMode === "code-and-conversation") {
        try {
          sessionManager.restoreSessionCode(sessionId, target.message.id);
        } catch (error) {
          errors.push(`Code restore failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      let conversationRestored = false;
      try {
        sessionManager.restoreSessionConversation(sessionId, target.message.id);
        conversationRestored = true;
      } catch (error) {
        errors.push(`Conversation restore failed: ${error instanceof Error ? error.message : String(error)}`);
      }

      refreshSessionsList();
      await refreshSkills(sessionId);
      setView("chat");
      setErrorLine(errors.length > 0 ? errors.join(" ") : null);
      if (conversationRestored) {
        setPromptDraft(buildPromptDraftFromSessionMessage(target.message, Date.now()));
      }
      reloadActiveSessionView(sessionId);
    },
    [reloadActiveSessionView, refreshSessionsList, refreshSkills, sessionManager, restoreQueuedPrompt]
  );

  const handleRawModeChange = useCallback(
    (nextMode: string, draft?: PromptDraft) => {
      if (draft && editingQueue) setPromptDraft(draft);
      const activeSessionId = sessionManager.getActiveSessionId();
      setMode(nextMode as RawMode);
      if (nextMode === RawMode.Lite || nextMode === RawMode.None) {
        try {
          writeRawMode(nextMode === RawMode.Lite ? "lite" : "normal");
        } catch {
          setErrorLine("Could not save display mode.");
        }
      }
      // Reset chat view state synchronously so the transition frame does not
      // re-render a stale welcome screen before handleSelectSession runs.
      setShowWelcome(false);
      setMessages([]);
      setWelcomeNonce((n) => n + 1);
      // Clear screen to remove stale formatted text.
      stdout.write(ANSI_CLEAR_SCREEN);

      setTimeout(() => {
        if (nextMode === RawMode.Raw) {
          const recentMessages = activeSessionId ? loadVisibleMessages(activeSessionId) : [];
          renderRawModeMessages(recentMessages, nextMode);
        } else if (activeSessionId) {
          // Switch to chat view to render messages.
          void resetStaticView(loadVisibleMessages(activeSessionId), { clearScreen: true });
        } else {
          // No active session: just show the welcome screen once.
          setWelcomeNonce((n) => n + 1);
          setShowWelcome(true);
        }
      }, 200);
    },
    [editingQueue, loadVisibleMessages, resetStaticView, sessionManager, setMode, stdout]
  );

  useEffect(() => {
    if (!stdout?.isTTY) {
      return;
    }
    if (columns <= 0) {
      return;
    }
    if (lastRenderedColumnsRef.current === null) {
      lastRenderedColumnsRef.current = columns;
      return;
    }
    if (lastRenderedColumnsRef.current === columns) {
      return;
    }
    lastRenderedColumnsRef.current = columns;

    if (mode === RawMode.Raw) {
      // In raw mode, re-render recent messages directly to stdout at the new width.
      // Use direct stdout instead of writeRef to avoid Ink interference.
      stdout.write(ANSI_CLEAR_SCREEN);
      const activeSessionId = sessionManager.getActiveSessionId();
      const recentMessages = activeSessionId ? loadVisibleMessages(activeSessionId) : [];
      renderRawModeMessages(recentMessages, mode);
      return;
    }

    // Force full redraw on terminal resize to avoid stale wrapped rows.
    writeRef.current("\u001B[2J\u001B[H");

    setMessages([]);
    setShowWelcome(false);
    setWelcomeNonce((n) => n + 1);

    const activeSessionId = sessionManager.getActiveSessionId();
    const nextMessages = activeSessionId && !busy ? loadVisibleMessages(activeSessionId) : messagesRef.current;
    setTimeout(() => {
      setMessages(nextMessages);
      setShowWelcome(true);
    }, 0);
  }, [busy, mode, sessionManager, columns, stdout, loadVisibleMessages]);

  const screenWidth = useMemo(() => columns ?? stdout?.columns ?? 80, [columns, stdout]);
  const screenHeight = useMemo(() => rows ?? stdout?.rows ?? 24, [rows, stdout]);
  const getSessionInfo = useCallback((): SessionInfo | null => {
    const activeSessionId = sessionManager.getActiveSessionId();
    const settings = resolveCurrentSettings(projectRoot, settingsFile);
    const model = settings.model || "";
    const thinkingEnabled = settings.thinkingEnabled;
    const reasoningEffort = settings.reasoningEffort;
    const maxContextTokens = settings.contextWindow;
    if (!activeSessionId) {
      return {
        activeSessionId: null,
        messageCount: 0,
        requestCount: 0,
        totalTokens: 0,
        activeTokens: 0,
        maxContextTokens,
        model,
        thinkingEnabled,
        reasoningEffort,
        toolUsage: {},
      };
    }
    const session = sessionManager.getSession(activeSessionId);
    const messages = sessionManager.listSessionMessages(activeSessionId);
    const usage = session?.usage;
    const totalTokens =
      usage && typeof (usage as { total_tokens?: unknown }).total_tokens === "number"
        ? ((usage as { total_tokens: number }).total_tokens ?? 0)
        : 0;
    const requestCount =
      usage && typeof (usage as { total_reqs?: unknown }).total_reqs === "number"
        ? ((usage as { total_reqs: number }).total_reqs ?? 0)
        : 0;
    const toolUsage: Record<string, number> = {};
    for (const msg of messages) {
      if (msg.role === "tool" && msg.meta?.function) {
        const fn = msg.meta.function as { name?: string };
        if (fn.name) {
          toolUsage[fn.name] = (toolUsage[fn.name] || 0) + 1;
        }
      }
    }
    return {
      activeSessionId,
      messageCount: messages.length,
      requestCount,
      totalTokens,
      activeTokens: session?.activeTokens ?? 0,
      maxContextTokens,
      model,
      thinkingEnabled,
      reasoningEffort,
      toolUsage,
    };
  }, [sessionManager, projectRoot, settingsFile]);
  const statusLineSegments = useStatusLine(resolvedSettings.statusline, projectRoot, getSessionInfo);
  const promptHistory = useMemo(() => buildPromptHistory(messages), [messages]);
  const getPromptHistory = useMemo(() => {
    if (!activeSessionId || truncatedSessionId !== activeSessionId) return () => promptHistory;
    // Recall and search can reach prompts outside the terminal replay window.
    let history: string[] | undefined;
    return () => (history ??= buildPromptHistory(sessionManager.listSessionMessages(activeSessionId)));
  }, [activeSessionId, truncatedSessionId, promptHistory, sessionManager]);
  const expandedThinkingId = findExpandedThinkingId(messages);
  const pendingQuestion = useMemo(() => {
    const question = findPendingAskUserQuestion(messages, activeStatus);
    if (question || activeStatus !== "waiting_for_user" || !activeSessionId || truncatedSessionId !== activeSessionId) {
      return question;
    }
    return findPendingAskUserQuestion(sessionManager.listSessionMessages(activeSessionId), activeStatus);
  }, [activeStatus, messages, activeSessionId, truncatedSessionId, sessionManager]);
  const shouldShowQuestionPrompt = Boolean(pendingQuestion && !dismissedQuestionIds.has(pendingQuestion.messageId));
  const pendingPromptDialog =
    !busy &&
    !editingQueue &&
    Boolean(
      shouldShowQuestionPrompt ||
      (activeStatus === "ask_permission" && activeAskPermissions?.length && !pendingPermissionReply) ||
      pendingPlanImplementation
    );

  const streamingContent =
    busy && view === "chat" && !isExiting && !showProcessStdout && streamProgress?.sessionId === activeSessionId
      ? streamProgress?.streamingContent
      : undefined;
  const streamingAnswer = useMemo(
    () =>
      streamingContent && controls.hasMeasured
        ? renderStreamingAnswer(streamingContent, screenWidth - 4, screenHeight - controls.height - 1)
        : "",
    [streamingContent, controls.hasMeasured, controls.height, screenWidth, screenHeight]
  );
  const loadingText = useMemo(
    () =>
      compacting
        ? "Compacting conversation..."
        : busy
          ? buildLoadingText({
              progress: streamProgress,
              retry: retryEvent,
              processes: runningProcesses,
              screenWidth,
              now: Date.now(),
            })
          : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- nowTick forces periodic recalculation for spinner animation
    [compacting, busy, streamProgress, retryEvent, runningProcesses, nowTick, screenWidth]
  );

  const welcomeItem: SessionMessage = useMemo(
    () => ({
      id: `__welcome__${welcomeNonce}`,
      sessionId: "",
      role: "system",
      content: "",
      contentParams: null,
      messageParams: null,
      compacted: false,
      visible: true,
      createTime: "",
      updateTime: "",
    }),
    [welcomeNonce]
  );
  const staticItems = useMemo(() => {
    if (mode === RawMode.Raw) {
      return [];
    }
    if (showWelcome && view === "chat") {
      return [welcomeItem, ...messages];
    }
    return messages;
  }, [mode, showWelcome, view, messages, welcomeItem]);
  const promptCursorLayoutKey = useMemo(() => {
    const lastStaticItem = staticItems.at(-1);
    return [
      view,
      busy ? "busy" : "idle",
      statusLine,
      errorLine ?? "",
      commandNotice ?? "",
      showProcessStdout ? "stdout" : "main",
      activeStatus ?? "",
      staticItems.length,
      historyRenderRevision,
      lastStaticItem?.id ?? "",
      lastStaticItem?.updateTime ?? "",
      ...queuedTargets.map(
        ({ message, queued }) => `${message.id}:${message.content}:${queued?.content.imageUrls?.length ?? 0}`
      ),
      shouldShowQuestionPrompt ? (pendingQuestion?.messageId ?? "") : "",
      activeAskPermissions?.length ?? 0,
      pendingPermissionReply ? "pending-permission-reply" : "no-pending-permission-reply",
    ].join("\u001E");
  }, [
    activeAskPermissions,
    activeStatus,
    busy,
    commandNotice,
    errorLine,
    pendingPermissionReply,
    pendingQuestion,
    queuedTargets,
    shouldShowQuestionPrompt,
    showProcessStdout,
    staticItems,
    historyRenderRevision,
    statusLine,
    view,
  ]);

  const handleQuestionAnswers = useCallback(
    (answers: AskUserQuestionAnswers) => {
      void handlePrompt({
        text: formatAskUserQuestionAnswers(answers),
        imageUrls: [],
        isAnswers: true,
      });
    },
    [handlePrompt]
  );

  const handleQuestionCancel = useCallback(() => {
    if (!pendingQuestion) {
      return;
    }
    setDismissedQuestionIds((prev) => new Set(prev).add(pendingQuestion.messageId));
    sessionManager.interruptSession(pendingQuestion.sessionId);
  }, [pendingQuestion, sessionManager]);

  const handlePermissionResult = useCallback(
    (result: PermissionPromptResult) => {
      const sessionId = sessionManager.getActiveSessionId();
      if (!sessionId) {
        return;
      }
      setPromptDraft(externalEditorDraftRef.current);
      if (result.permissions.some(({ permission }) => permission === "deny")) {
        setPendingPermissionReply({ sessionId, result });
        setStatusLine("Permission denied. Add a reply, then press Enter to continue.");
        sessionManager.denySessionPermission(sessionId);
        return;
      }
      void handlePrompt({
        text: "/continue",
        imageUrls: [],
        command: "continue",
        ...result,
      });
    },
    [handlePrompt, sessionManager]
  );

  const handlePermissionCancel = useCallback(() => {
    sessionManager.interruptActiveSession();
    setActiveStatus("interrupted");
    setActiveAskPermissions(undefined);
    setPromptDraft(externalEditorDraftRef.current);
    refreshSessionsList();
  }, [refreshSessionsList, sessionManager]);

  if (mode === RawMode.Raw) {
    return <RawModeExitPrompt onExit={(prev) => handleRawModeChange(prev)} />;
  }

  const closePicker = () => setView("chat");
  const renderSessions = (worktreePath?: string, onBack = closePicker) => (
    <SessionList
      sessions={sessions.filter(
        (entry) =>
          !entry.subagent && (!worktreePath || (entry.worktreePath ?? sessionManager.getSourceRoot()) === worktreePath)
      )}
      activeSessionId={activeSessionId}
      currentMainId={activeAgent?.rootSessionId}
      hasSubagents={(id) => sessions.some((entry) => entry.subagent?.rootSessionId === id)}
      worktreePath={worktreePath?.replace(/\p{Cc}/gu, " ")}
      isMissing={(session) => sessionManager.isWorktreeMissing(session)}
      onSelect={(id) => void handleSelectSession(id)}
      onCancel={onBack}
      onDelete={(id) => void handleDeleteSession(id)}
      onRename={(id, newName) => {
        if (sessionManager.renameSession(id, newName)) {
          refreshSessionsList();
          setStatusLine(`Session renamed to "${newName}".`);
        } else {
          setErrorLine("Failed to rename session.");
        }
      }}
    />
  );

  const canInterrupt = busy || activeStatus === "waiting_for_agent";
  const currentSession = activeSessionId ? sessionManager.getSession(activeSessionId) : null;
  const currentStats = currentSession?.stats;
  const promptTokens =
    typeof currentSession?.usage?.prompt_tokens === "number" ? currentSession.usage.prompt_tokens : 0;
  const cachedInputTokens =
    typeof currentSession?.usage?.prompt_cache_hit_tokens === "number"
      ? currentSession.usage.prompt_cache_hit_tokens
      : typeof currentSession?.usage?.prompt_tokens_details?.cached_tokens === "number"
        ? currentSession.usage.prompt_tokens_details.cached_tokens
        : 0;
  const statusUsage = currentSession?.usage
    ? {
        promptTokens: Math.max(0, promptTokens - cachedInputTokens),
        cachedInputTokens: Math.max(0, cachedInputTokens),
        outputTokens: Math.max(0, currentSession.usage.completion_tokens ?? 0),
      }
    : undefined;
  const chatControls = (
    <Box ref={controlsRef} flexDirection="column" width={screenWidth}>
      {view === "chat" &&
        queuedTargets.map(({ message }) => (
          <MessageView key={message.id} message={message} projectRoot={projectRoot} width={screenWidth} />
        ))}
      {(canInterrupt || statusLine) && !isExiting ? (
        <StatusLine busy={canInterrupt} text={statusLine} width={screenWidth} />
      ) : null}
      {view === "chat" && !isExiting && waitingAgent && (
        <Text color="yellow">
          {waitingAgent.subagent?.name}{" "}
          {waitingAgent.status === "ask_permission" ? "needs permission" : "needs your input"}. Open /subagents to
          respond.
        </Text>
      )}
      {commandNotice && !isExiting ? (
        <Box>
          <Text dimColor>{commandNotice}</Text>
        </Box>
      ) : null}
      {errorLine ? (
        <Box>
          <Text color="red">Error: {errorLine}</Text>
        </Box>
      ) : null}
      {missingWorktree && view === "chat" && (
        <Text color="yellow">
          Worktree missing. This conversation is read-only. Use /new to start in the source checkout.
        </Text>
      )}
      {isExiting ? (
        exitSummary ? null : (
          <Text dimColor>Exiting…</Text>
        )
      ) : apiKeySetup ? (
        apiKeySetup
      ) : showProcessStdout ? (
        <ProcessStdoutView
          key={activeSessionId}
          items={processOutputItems}
          processStdoutRef={processStdoutRef}
          onDismiss={handleDismissProcessStdout}
          onAdjustTimeout={handleAdjustBashTimeout}
          screenWidth={screenWidth}
          screenHeight={screenHeight}
        />
      ) : view === "agent-list" && activeSessionId ? (
        <SessionList
          agents
          sessions={sessionManager.listAgentTree(activeSessionId)}
          activeSessionId={activeSessionId}
          onSelect={(id) => {
            if (id === activeSessionId) return closePicker();
            const draft = editingQueue ? savedQueueDraft.current : promptDraft;
            if (draft) agentDrafts.current.set(activeSessionId, draft);
            void handleSelectSession(id);
          }}
          onCancel={closePicker}
        />
      ) : view === "session-list" ? (
        renderSessions()
      ) : view === "worktree-list" ? (
        <WorktreeList
          manager={sessionManager}
          onCancel={closePicker}
          onResume={renderSessions}
          onNew={async (error) => {
            await resetToWelcome();
            refreshSessionsList();
            if (error) setErrorLine(error);
          }}
        />
      ) : view === "undo" ? (
        <UndoSelector
          targets={undoTargets}
          busy={busy}
          onSelect={(target, restoreMode) => void handleUndoRestore(target, restoreMode)}
          onCancel={() => {
            setPromptDraft(savedQueueDraft.current);
            savedQueueDraft.current = null;
            setView("chat");
          }}
        />
      ) : view === "mcp-status" ? (
        <McpStatusList
          statuses={mcpStatuses}
          onCancel={() => setView("chat")}
          onReconnect={(name) => {
            const latest = resolveCurrentSettings(projectRoot, settingsFile);
            void sessionManager.reconnectMcpServer(name, latest.mcpServers?.[name]);
          }}
        />
      ) : view === "status" ? (
        <StatusPanel
          width={screenWidth}
          model={resolvedSettings.model}
          directory={projectRoot}
          permissions={resolvedSettings.permissions.defaultMode}
          session={activeSessionId}
          usage={statusUsage}
          activity={currentStats}
          onCancel={() => setView("chat")}
        />
      ) : !missingWorktree &&
        shouldShowQuestionPrompt &&
        pendingQuestion &&
        !busy &&
        !editingQueue &&
        !externalEditorRunning ? (
        <AskUserQuestionPrompt
          questions={pendingQuestion.questions}
          onSubmit={handleQuestionAnswers}
          onCancel={handleQuestionCancel}
        />
      ) : !missingWorktree &&
        activeStatus === "ask_permission" &&
        activeAskPermissions &&
        activeAskPermissions.length > 0 &&
        !pendingPermissionReply &&
        !externalEditorRunning &&
        !editingQueue &&
        !busy ? (
        <PermissionPrompt
          key={sessionManager.getActiveSessionId()}
          requests={activeAskPermissions}
          planMode={sessionManager.getSession(sessionManager.getActiveSessionId() ?? "")?.planMode === true}
          onSubmit={handlePermissionResult}
          onCancel={handlePermissionCancel}
        />
      ) : !missingWorktree && pendingPlanImplementation && !busy && !editingQueue && !externalEditorRunning ? (
        <PlanImplementationPrompt onSelect={handlePlanImplementationChoice} />
      ) : (
        <PromptInput
          key={sessionManager.getActiveSessionId() ?? "new"}
          projectRoot={projectRoot}
          agentName={activeAgent?.name}
          screenWidth={screenWidth}
          skills={skills}
          modelConfig={resolvedSettings}
          reasoningSummary={resolvedSettings.experimental.reasoningSummary}
          promptHistory={promptHistory}
          getPromptHistory={getPromptHistory}
          busy={busy}
          canInterrupt={canInterrupt}
          pendingMessageCount={queuedTargets.filter(({ message }) => message.id !== preparingPromptId).length}
          cursorLayoutKey={promptCursorLayoutKey}
          loadingText={loadingText}
          promptDraft={promptDraft}
          onExternalEditorChange={(running, draft) => {
            setExternalEditorRunning(running);
            if (!running && draft && pendingPromptDialog) {
              externalEditorDraftRef.current = draft;
              setPromptDraft(draft);
            }
          }}
          onPromptDraftApplied={handlePromptDraftApplied}
          editingQueuedMessage={Boolean(editingQueue)}
          onCancelQueueEdit={() => {
            if (editingQueue) sessionManager.finishQueuedMessageEdit(editingQueue.sessionId, editingQueue.id);
            setEditingQueue(null);
            setPromptDraft(
              savedQueueDraft.current
                ? { ...savedQueueDraft.current, nonce: Date.now() }
                : { nonce: Date.now(), text: "", imageUrls: [] }
            );
            if (savedQueueDraft.current?.planMode !== undefined) setPlanMode(savedQueueDraft.current.planMode);
            savedQueueDraft.current = null;
          }}
          onSubmit={handleSubmit}
          onModelConfigChange={handleModelConfigChange}
          onReasoningSummaryChange={handleReasoningSummaryChange}
          onPermissionSettingsChange={handlePermissionSettingsChange}
          onRawModeChange={handleRawModeChange}
          onInterrupt={handleInterrupt}
          onToggleProcessStdout={handleToggleProcessStdout}
          onExitShortcut={handleExitShortcut}
          placeholder="Type your message..."
          statusLineSegments={statusLineSegments}
          statusLineSeparator={resolvedSettings.statusline.separator}
          planMode={planMode}
          onPlanModeChange={setPlanMode}
        />
      )}
    </Box>
  );

  return (
    <Box flexDirection="column" width={screenWidth}>
      <StaticMessageHistory
        key={welcomeNonce}
        messages={staticItems}
        width={screenWidth}
        isExiting={isExiting}
        onItemsRendered={handleHistoryRendered}
      >
        {(item, imagePreviews) => {
          if (item.id.startsWith("__welcome__")) {
            return (
              <WelcomeScreen
                key={item.id}
                projectRoot={projectRoot}
                settings={resolvedSettings}
                skills={skills}
                width={screenWidth}
              />
            );
          }
          return (
            <MessageView
              key={item.id}
              message={item}
              projectRoot={projectRoot}
              collapsed={isCollapsedThinking(item, expandedThinkingId)}
              width={screenWidth}
              imagePreviews={imagePreviews}
              permanentImages
            />
          );
        }}
      </StaticMessageHistory>
      {streamingAnswer ? (
        <Box marginLeft={1} gap={1}>
          <Text color="#229ac3">✦</Text>
          <Box width={screenWidth - 4}>
            <Text wrap="truncate-end">{streamingAnswer}</Text>
          </Box>
        </Box>
      ) : null}
      {chatControls}
    </Box>
  );
}

export default App;
