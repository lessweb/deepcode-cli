import { test } from "node:test";
import assert from "node:assert/strict";
import type {
  AskPermissionRequest,
  ResolvedDeepcodingSettings,
  SessionEntry,
  SessionManagerOptions,
  SessionMessage,
  SessionStatus,
  UserPromptContent,
} from "@vegamo/deepcode-core";
import { formatPermissionConfirmationError, runExecMode, type ExecRunnerDependencies } from "../exec-runner";
import type { ExecInputStream } from "../exec-input";

const RESUME_ID = "0a5cb7a5-c39d-4c39-a11b-05f8b22b8df6";

function createSettings(
  permissions: ResolvedDeepcodingSettings["permissions"] = {
    allow: [],
    deny: [],
    ask: [],
    defaultMode: "allowAll",
    addWorkingDirs: [],
  }
): ResolvedDeepcodingSettings {
  return {
    env: {},
    maxSessionEntries: 50,
    subagent: { maxDepth: 1, maxActiveSubagents: 8 },
    experimental: { reasoningSummary: "off", reasoningSummaryModel: "deepseek-flash" },
    history: { persistence: "none", maxBytes: 10485760 },
    baseURL: "https://example.invalid",
    model: "test-model",
    contextWindow: 256 * 1024,
    autoCompactWindow: 128 * 1024,
    thinkingEnabled: false,
    reasoningEffort: "high",
    debugLogEnabled: false,
    telemetryEnabled: false,
    deepseekSearchApiEnabled: false,
    multimodal: "default",
    filesApiEnabled: false,
    filesApiTimeoutMs: 60_000,
    fileExpiresAfterSeconds: 604_800,
    fileRefreshMarginSeconds: 3_600,
    fileQuotaCleanupBatch: 100,
    maxRequestFilesBytes: 128 * 1024 * 1024,
    permissions,
    enabledSkills: {},
    statusline: { enabled: false, refreshMs: 1000, separator: " | ", providers: [] },
  };
}

function createEntry(id: string, status: SessionStatus, overrides: Partial<SessionEntry> = {}): SessionEntry {
  return {
    id,
    summary: "task",
    assistantReply: null,
    assistantThinking: null,
    assistantRefusal: null,
    toolCalls: null,
    status,
    failReason: null,
    usage: null,
    usagePerModel: null,
    activeTokens: 0,
    createTime: "2026-01-01T00:00:00.000Z",
    updateTime: "2026-01-01T00:00:00.000Z",
    processes: null,
    ...overrides,
  };
}

function ttyInput(): ExecInputStream {
  return {
    isTTY: true,
    async *[Symbol.asyncIterator]() {},
  };
}

function pipedInput(content: string): ExecInputStream {
  return {
    isTTY: false,
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(content);
    },
  };
}

type ManagerScenario = {
  finalStatus?: SessionStatus;
  finalReply?: string | null;
  finalMessageParams?: unknown;
  failReason?: string | null;
  resumeExists?: boolean;
  throwFromPrompt?: Error;
  duringPrompt?: () => void;
  child?: SessionEntry;
  onTreeIdle?: (root: SessionEntry, onMessage: SessionManagerOptions["onAssistantMessage"]) => void;
  askPermissions?: AskPermissionRequest[];
  permissions?: ResolvedDeepcodingSettings["permissions"];
};

function createHarness(scenario: ManagerScenario = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const submitted: UserPromptContent[] = [];
  const signalListeners = new Set<() => void>();
  let disposed = 0;
  let interrupted = 0;
  let activeId: string | null = null;
  let forkedFrom: string | null = null;
  let entry: SessionEntry | null = scenario.resumeExists ? createEntry(RESUME_ID, "completed") : null;
  let managerOptions: SessionManagerOptions | null = null;
  let initializedMcp: unknown;

  const dependencies: Partial<ExecRunnerDependencies> = {
    resolveSettings: () => createSettings(scenario.permissions),
    signalTarget: {
      on: (_event, listener) => signalListeners.add(listener),
      off: (_event, listener) => signalListeners.delete(listener),
    },
    writeStdoutLine: (message) => stdout.push(message),
    writeStderrLine: (message) => stderr.push(message),
    createSessionManager: (options) => {
      managerOptions = options;
      return {
        dispose: () => {
          disposed += 1;
        },
        getActiveSessionId: () => activeId,
        getSession: (sessionId) => (entry?.id === sessionId ? entry : null),
        listAgentTree: () => (entry ? [entry, ...(scenario.child ? [scenario.child] : [])] : []),
        waitForAgentTreeIdle: async (sessionId) => {
          assert.equal(sessionId, activeId);
          if (entry) scenario.onTreeIdle?.(entry, options.onAssistantMessage);
        },
        forkSession: (sessionId) => {
          forkedFrom = sessionId;
          activeId = "forked-session";
          entry = createEntry(activeId, "completed");
          return activeId;
        },
        handleUserPrompt: async (prompt, promptOptions) => {
          submitted.push(prompt);
          if (scenario.throwFromPrompt) throw scenario.throwFromPrompt;
          activeId ??= promptOptions?.sessionId ?? "new-session";
          options.onSessionEntryUpdated?.(createEntry(activeId, "processing"));
          options.onAssistantMessage(
            {
              id: "tool-message",
              sessionId: activeId,
              role: "assistant",
              content: "",
              contentParams: null,
              messageParams: { tool_calls: [{ function: { name: "read" } }] },
              compacted: false,
              visible: false,
              createTime: "2026-01-01T00:00:00.000Z",
              updateTime: "2026-01-01T00:00:00.000Z",
            },
            true
          );
          options.onProcessStdout?.(123, "process output\n", activeId);
          scenario.duringPrompt?.();
          entry = createEntry(activeId, scenario.finalStatus ?? "completed", {
            assistantReply: scenario.finalReply === undefined ? "final answer" : scenario.finalReply,
            failReason: scenario.failReason ?? null,
            askPermissions: scenario.askPermissions,
          });
          const finalMessage: SessionMessage = {
            id: "final-message",
            sessionId: activeId,
            role: "assistant",
            content: entry.assistantReply,
            contentParams: null,
            messageParams: scenario.finalMessageParams ?? null,
            compacted: false,
            visible: Boolean(entry.assistantReply),
            createTime: entry.createTime,
            updateTime: entry.updateTime,
          };
          options.onAssistantMessage(finalMessage, true);
          options.onAssistantMessage({ ...finalMessage, id: "notice", content: "diagnostic" }, false);
          options.onAssistantMessage({ ...finalMessage, id: "tool", role: "tool", content: "tool output" }, true);
          options.onSessionEntryUpdated?.(entry);
        },
        initMcpServers: async (servers) => {
          initializedMcp = servers;
        },
        interruptActiveSession: () => {
          interrupted += 1;
          if (activeId) entry = createEntry(activeId, "interrupted", { failReason: "interrupted" });
        },
        setActiveSessionId: (sessionId) => {
          activeId = sessionId;
        },
      };
    },
  };

  return {
    dependencies,
    emitSigint: () => {
      for (const listener of signalListeners) listener();
    },
    get disposed() {
      return disposed;
    },
    get initializedMcp() {
      return initializedMcp;
    },
    get interrupted() {
      return interrupted;
    },
    get forkedFrom() {
      return forkedFrom;
    },
    get managerOptions() {
      return managerOptions;
    },
    stderr,
    stdout,
    submitted,
  };
}

test("runExecMode creates a non-interactive session without progress output", async () => {
  const harness = createHarness();
  const code = await runExecMode(
    { prompt: "task", projectRoot: "/tmp/project", input: ttyInput() },
    harness.dependencies
  );

  assert.equal(code, 0);
  assert.deepEqual(harness.stdout, ["final answer"]);
  assert.deepEqual(harness.submitted, [{ text: "task" }]);
  assert.equal(harness.managerOptions?.nonInteractive, true);
  assert.equal(harness.initializedMcp, undefined);
  assert.deepEqual(harness.stderr, []);
  assert.equal(harness.disposed, 1);
});

for (const json of [true, false]) {
  test(`runExecMode waits for delegation and returns only the parent reply (json=${json})`, async () => {
    const harness = createHarness({
      child: createEntry("child", "completed"),
      onTreeIdle: (root, onMessage) => {
        root.assistantReply = "summary";
        const message: SessionMessage = {
          id: "summary",
          sessionId: root.id,
          role: "assistant",
          content: root.assistantReply,
          contentParams: null,
          messageParams: null,
          compacted: false,
          visible: true,
          createTime: root.createTime,
          updateTime: root.updateTime,
        };
        onMessage(message, true);
        onMessage({ ...message, sessionId: "child", content: "child answer" }, true);
      },
    });
    const code = await runExecMode(
      { prompt: "delegate", projectRoot: "/tmp/project", input: ttyInput(), json },
      harness.dependencies
    );
    assert.equal(code, 0);
    assert.equal(harness.stdout.length, 1);
    assert.equal(json ? JSON.parse(harness.stdout[0]).content : harness.stdout[0], "summary");
  });
}

test("runExecMode reports a child's pending approval even after its parent finishes", async () => {
  const harness = createHarness({
    child: createEntry("child", "ask_permission", {
      askPermissions: [{ toolCallId: "write", name: "write", command: "write file", scopes: ["write-in-cwd"] }],
    }),
  });
  const code = await runExecMode(
    { prompt: "delegate", projectRoot: "/tmp/project", input: ttyInput() },
    harness.dependencies
  );
  assert.equal(code, 1);
  assert.deepEqual(harness.stdout, []);
  assert.match(harness.stderr[0], /Tool: write/);
});

test("runExecMode submits piped stdin in the persisted user prompt", async () => {
  const harness = createHarness();
  const code = await runExecMode(
    { prompt: "explain", projectRoot: "/tmp/project", input: pipedInput("details") },
    harness.dependencies
  );

  assert.equal(code, 0);
  assert.deepEqual(harness.submitted, [{ text: "explain\n\n<stdin>\ndetails\n</stdin>" }]);
  assert.deepEqual(harness.stderr, []);
});

for (const sessionOptions of [
  { sessionId: RESUME_ID },
  { resumeSessionId: RESUME_ID },
  { forkSessionId: RESUME_ID },
  {},
]) {
  test(`runExecMode outputs only the final message as JSON with ${JSON.stringify(sessionOptions)}`, async () => {
    const harness = createHarness({ resumeExists: true, finalMessageParams: { reasoning_content: "thoughts" } });
    const code = await runExecMode(
      { prompt: "task", projectRoot: "/tmp/project", input: ttyInput(), json: true, ...sessionOptions },
      harness.dependencies
    );
    assert.equal(code, 0);
    assert.equal(harness.stdout.length, 1);
    assert.deepEqual(JSON.parse(harness.stdout[0]), {
      id: "final-message",
      sessionId: sessionOptions.forkSessionId
        ? "forked-session"
        : (sessionOptions.sessionId ?? sessionOptions.resumeSessionId ?? "new-session"),
      role: "assistant",
      content: "final answer",
      messageParams: { reasoning_content: "thoughts" },
      compacted: false,
      visible: true,
      createTime: "2026-01-01T00:00:00.000Z",
      updateTime: "2026-01-01T00:00:00.000Z",
    });
    assert.deepEqual(harness.stderr, []);
    assert.equal(harness.disposed, 1);
  });
}

test("runExecMode outputs JSON even when the final message has no text", async () => {
  const harness = createHarness({ finalReply: null });
  const code = await runExecMode(
    { prompt: "task", projectRoot: "/tmp/project", input: ttyInput(), json: true },
    harness.dependencies
  );
  assert.equal(code, 0);
  const message = JSON.parse(harness.stdout[0]);
  assert.equal(message.id, "final-message");
  assert.equal(message.visible, false);
  assert.equal("content" in message, false);
});

for (const finalStatus of ["failed", "ask_permission", "waiting_for_user", "interrupted"] as const) {
  test(`runExecMode keeps stderr diagnostics and exit status in JSON mode for ${finalStatus}`, async () => {
    const harness = createHarness({ finalStatus });
    const code = await runExecMode(
      { prompt: "task", projectRoot: "/tmp/project", input: ttyInput(), json: true },
      harness.dependencies
    );
    assert.equal(code, 1);
    assert.deepEqual(harness.stdout, []);
    assert.equal(harness.stderr.length, 1);
    assert.equal(harness.disposed, 1);
  });
}

test("runExecMode keeps stdout empty on SIGINT in JSON mode", async () => {
  const harness = createHarness({ duringPrompt: () => harness.emitSigint() });
  const code = await runExecMode(
    { prompt: "task", projectRoot: "/tmp/project", input: ttyInput(), json: true },
    harness.dependencies
  );
  assert.equal(code, 130);
  assert.deepEqual(harness.stdout, []);
  assert.equal(harness.disposed, 1);
});

test("runExecMode resumes a validated session before submitting", async () => {
  const harness = createHarness({ resumeExists: true, finalReply: "continued" });
  const code = await runExecMode(
    { prompt: "continue", projectRoot: "/tmp/project", resumeSessionId: RESUME_ID, input: ttyInput() },
    harness.dependencies
  );

  assert.equal(code, 0);
  assert.deepEqual(harness.stdout, ["continued"]);
  assert.deepEqual(harness.submitted, [{ text: "continue" }]);
});

test("runExecMode rejects a missing resume session and disposes resources", async () => {
  const harness = createHarness();
  const code = await runExecMode(
    { prompt: "continue", projectRoot: "/tmp/project", resumeSessionId: RESUME_ID, input: ttyInput() },
    harness.dependencies
  );

  assert.equal(code, 1);
  assert.deepEqual(harness.stdout, []);
  assert.match(harness.stderr.join("\n"), /No saved session found/);
  assert.equal(harness.disposed, 1);
});

test("runExecMode forks a validated session before submitting", async () => {
  const harness = createHarness({ resumeExists: true, finalReply: "fork continued" });
  const code = await runExecMode(
    { prompt: "continue", projectRoot: "/tmp/project", forkSessionId: RESUME_ID, input: ttyInput() },
    harness.dependencies
  );

  assert.equal(code, 0);
  assert.equal(harness.forkedFrom, RESUME_ID);
  assert.deepEqual(harness.stdout, ["fork continued"]);
  assert.deepEqual(harness.submitted, [{ text: "continue" }]);
});

test("runExecMode rejects a missing fork source and disposes resources", async () => {
  const harness = createHarness();
  const code = await runExecMode(
    { prompt: "continue", projectRoot: "/tmp/project", forkSessionId: RESUME_ID, input: ttyInput() },
    harness.dependencies
  );

  assert.equal(code, 1);
  assert.equal(harness.forkedFrom, null);
  assert.deepEqual(harness.stdout, []);
  assert.match(harness.stderr.join("\n"), /No saved session found/);
  assert.equal(harness.disposed, 1);
});

test("runExecMode reports the tool, action, scope, and reason for required permission", async () => {
  const harness = createHarness({
    finalStatus: "ask_permission",
    permissions: { allow: [], deny: [], ask: ["network"], defaultMode: "allowAll", addWorkingDirs: [] },
    askPermissions: [
      {
        toolCallId: "weather-search",
        name: "WebSearch",
        command: "重庆未来3天天气预报",
        scopes: ["network"],
      },
    ],
  });
  const code = await runExecMode(
    { prompt: "task", projectRoot: "/tmp/project", input: ttyInput() },
    harness.dependencies
  );

  assert.equal(code, 1);
  assert.deepEqual(harness.stdout, []);
  assert.equal(harness.stderr.length, 1);
  assert.match(harness.stderr[0], /Tool: WebSearch/);
  assert.match(harness.stderr[0], /Action: 重庆未来3天天气预报/);
  assert.match(harness.stderr[0], /network: network access/);
  assert.match(harness.stderr[0], /"network" is configured in permissions\.ask/);
  assert.equal(harness.disposed, 1);
});

test("formatPermissionConfirmationError describes temporary directory scopes", () => {
  const message = formatPermissionConfirmationError(
    [
      {
        toolCallId: "write-tmp",
        name: "write",
        command: "write /tmp/output.txt",
        scopes: ["write-in-tmp"],
      },
    ],
    {
      allow: [],
      deny: [],
      ask: ["write-in-tmp"],
      defaultMode: "allowAll",
      addWorkingDirs: [],
    }
  );

  assert.match(message, /write-in-tmp: write files inside system temporary directories/);
  assert.match(message, /"write-in-tmp" is configured in permissions\.ask/);
});

test("runExecMode treats unexpected user-input states as failures", async () => {
  const harness = createHarness({ finalStatus: "waiting_for_user" });
  const code = await runExecMode(
    { prompt: "task", projectRoot: "/tmp/project", input: ttyInput() },
    harness.dependencies
  );
  assert.equal(code, 1);
  assert.deepEqual(harness.stdout, []);
  assert.match(harness.stderr.join("\n"), /unavailable in --exec mode/);
  assert.equal(harness.disposed, 1);
});

test("runExecMode reports model failures on stderr", async () => {
  const harness = createHarness({ finalStatus: "failed", failReason: "provider unavailable" });
  const code = await runExecMode(
    { prompt: "task", projectRoot: "/tmp/project", input: ttyInput() },
    harness.dependencies
  );

  assert.equal(code, 1);
  assert.deepEqual(harness.stdout, []);
  assert.equal(harness.stderr.includes("Execution failed: provider unavailable"), true);
  assert.equal(harness.disposed, 1);
});

test("runExecMode returns 130 and interrupts the active session on SIGINT", async () => {
  let emitSigint = (): void => {};
  const harness = createHarness({ duringPrompt: () => emitSigint() });
  emitSigint = harness.emitSigint;
  const code = await runExecMode(
    { prompt: "task", projectRoot: "/tmp/project", input: ttyInput() },
    harness.dependencies
  );

  assert.equal(code, 130);
  assert.deepEqual(harness.stdout, []);
  assert.equal(harness.interrupted, 1);
  assert.equal(harness.disposed, 1);
});

test("runExecMode catches prompt execution errors and disposes resources", async () => {
  const harness = createHarness({ throwFromPrompt: new Error("request exploded") });
  const code = await runExecMode(
    { prompt: "task", projectRoot: "/tmp/project", input: ttyInput() },
    harness.dependencies
  );

  assert.equal(code, 1);
  assert.match(harness.stderr.join("\n"), /deepcode: request exploded/);
  assert.equal(harness.disposed, 1);
});

test("runExecMode disposes resources when stdin cannot be read", async () => {
  const harness = createHarness();
  const brokenInput: ExecInputStream = {
    isTTY: false,
    [Symbol.asyncIterator]() {
      return {
        next: async () => {
          throw new Error("stdin unavailable");
        },
      };
    },
  };
  const code = await runExecMode(
    { prompt: "task", projectRoot: "/tmp/project", input: brokenInput },
    harness.dependencies
  );

  assert.equal(code, 1);
  assert.match(harness.stderr.join("\n"), /Failed to read stdin: stdin unavailable/);
  assert.equal(harness.disposed, 1);
});

test("exec uses the selected settings file for startup and subsequent session reads", async () => {
  const h = createHarness();
  const reads: unknown[][] = [];
  h.dependencies.resolveSettings = (...args) => {
    reads.push(args);
    return createSettings();
  };
  const code = await runExecMode(
    { prompt: "hello", projectRoot: "/workspace", settingsFile: "/config/custom.json", input: ttyInput() },
    h.dependencies
  );
  assert.equal(code, 0);
  h.managerOptions!.getResolvedSettings();
  assert.deepEqual(reads, [
    ["/workspace", "/config/custom.json"],
    ["/workspace", "/config/custom.json"],
  ]);
});
