import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { SessionManager, type SessionEntry } from "../session";
import { resolveSettingsSources, type SubagentSettings } from "../settings";

const delegate = (id: string, name?: string) => ({
  id,
  type: "function",
  function: { name: "subagent", arguments: JSON.stringify({ description: "Task " + id, prompt: "work " + id, name }) },
});
const reply = (content: string, ...tool_calls: unknown[]) => ({ choices: [{ message: { content, tool_calls } }] });
const question = {
  id: "question",
  type: "function",
  function: {
    name: "AskUserQuestion",
    arguments: JSON.stringify({ questions: [{ question: "What next?", options: [{ label: "A" }] }] }),
  },
};

function setup(t: TestContext, run: (input: string, request: any) => unknown, subagent?: Partial<SubagentSettings>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deepcode-agent-"));
  const managers: SessionManager[] = [];
  const updates: SessionEntry[] = [];
  t.after(() => {
    for (const manager of managers) manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const open = (nonInteractive = false) => {
    const create = async (request: any) =>
      run(request.messages.find((message: any) => message.role === "user")?.content, request);
    const manager = new SessionManager({
      projectRoot: root,
      nonInteractive,
      createOpenAIClient: () => ({
        client: { chat: { completions: { create } } } as any,
        model: "test",
        thinkingEnabled: false,
      }),
      getResolvedSettings: () => ({ model: "test", history: { persistence: "none", maxBytes: 0 }, subagent }),
      renderMarkdown: (text) => text,
      onAssistantMessage: () => {},
      onSessionEntryUpdated: (entry) => updates.push(entry),
    });
    managers.push(manager);
    const internal = manager as any;
    internal.getProjectStorage = () => ({
      projectCode: "test",
      projectDir: path.join(root, "storage"),
      sessionsIndexPath: path.join(root, "storage", "sessions-index.json"),
    });
    internal.maybeGenerateSessionTitle = () => {};
    internal.reportNewPrompt = () => {};
    manager.listSkills = async () => [];
    return manager;
  };
  return { manager: open(), open, updates, indexPath: path.join(root, "storage", "sessions-index.json") };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("parallel workers wake an idle parent, respect plan mode and survive picker changes", async (t) => {
  const gate = deferred();
  const lastWorker = deferred();
  let turn = 0;
  const requests: any[] = [];
  const { manager, open, updates } = setup(t, async (input, request) => {
    requests.push(request);
    if (input === "main") return ++turn === 1 ? reply("", delegate("a"), delegate("b", "tester")) : reply("summary");
    if (request.messages.at(-1).content === "finish last") await lastWorker.promise;
    await gate.promise;
    return reply("answer " + input);
  });
  const id = await manager.createSession({ text: "main", planMode: true });
  const tree = manager.listAgentTree(id);
  assert.equal(tree[0].status, "waiting_for_agent");
  assert.equal(manager.isSessionRunning(id), false);
  assert.equal(manager.getQueuePausedReason(id), undefined);
  assert.ok(!updates.some((entry) => entry.id === id && entry.status === "completed"));
  assert.deepEqual(
    tree.map((e) => e.subagent?.name),
    [undefined, "agent-1", "tester"]
  );
  assert.equal(manager.getActiveSessionId(), id);
  assert.equal(manager.deleteSession(id), false);
  manager.setActiveSessionId(tree[1].id);
  gate.resolve();
  await manager.waitForAgentTreeIdle(id);
  assert.equal(manager.getActiveSessionId(), tree[1].id);
  assert.equal(manager.getSession(tree[1].id)?.planMode, true);
  assert.equal(manager.getSession(id)?.assistantReply, "summary");
  assert.equal(manager.getSession(id)?.status, "completed");
  const rootStates = updates.filter((entry) => entry.id === id).map((entry) => entry.status);
  assert.ok(rootStates.lastIndexOf("processing") > rootStates.lastIndexOf("waiting_for_agent"));
  assert.ok(rootStates.indexOf("completed") > rootStates.lastIndexOf("waiting_for_agent"));
  const messages = manager.listSessionMessages(id);
  const results = messages.filter((m) => m.meta?.subagentResult);
  assert.equal(results.length, 2);
  assert.ok(results.every((m) => !m.visible && m.content?.includes("answer work")));
  assert.equal(messages.filter((m) => m.meta?.subagent).length, 2);
  const workers = requests.filter((r) => r.messages.some((m: any) => m.content?.startsWith("work ")));
  assert.equal(workers.length, 2);
  assert.ok(workers.every((r) => !r.tools.some((tool: any) => tool.function.name === "subagent")));
  assert.ok(requests[0].tools.some((tool: any) => tool.function.name === "subagent"));
  assert.ok(requests.at(-1).messages.some((m: any) => m.content?.includes("answer work")));
  const slow = manager.replySession(tree[2].id, { text: "finish last" });
  await manager.replySession(tree[1].id, { text: "finish first" });
  await manager.waitForSessionIdle(id);
  assert.equal(manager.getSession(id)?.status, "waiting_for_agent");
  assert.equal(manager.listSessionMessages(id).filter((m) => m.meta?.subagentResult).length, 3);
  lastWorker.resolve();
  await slow;
  await manager.waitForAgentTreeIdle(id);
  assert.equal(manager.getSession(id)?.status, "completed");
  assert.equal(manager.listSessionMessages(id).filter((m) => m.meta?.subagentResult).length, 4);
  manager.dispose();
  const loaded = open();
  assert.deepEqual(
    loaded.listMainSessions().map((e) => e.id),
    [id]
  );
  assert.deepEqual(
    loaded.listAgentTree(tree[2].id).map((e) => e.id),
    tree.map((e) => e.id)
  );
  assert.equal(loaded.getRootSessionId(tree[1].id), id);
  const fork = loaded.forkSession(tree[1].id);
  assert.equal(loaded.getSession(fork)?.subagent, undefined);
  assert.equal(loaded.deleteSession(id), true);
  assert.deepEqual(
    loaded.listSessions().map((e) => e.id),
    [fork]
  );
});

test("restored requests use the child's depth for both tool docs and schema without rewriting history", async (t) => {
  const limits = { maxDepth: 1 };
  const requests: { docs: boolean; schema: boolean; questions: boolean }[] = [];
  const { manager, open } = setup(
    t,
    (input, request) => {
      if (input === "main")
        return request.messages.some((m: any) => m.role === "tool") ? reply("summary") : reply("", delegate("a"));
      const system = request.messages[0].content;
      requests.push({
        docs: system.includes("## Subagent"),
        schema: request.tools.some((tool: any) => tool.function.name === "subagent"),
        questions: system.includes("## AskUserQuestion"),
      });
      return reply("done");
    },
    limits
  );
  const root = await manager.createSession({ text: "main" });
  await manager.waitForAgentTreeIdle(root);
  const child = manager.listAgentTree(root)[1].id;
  const original = manager.listSessionMessages(child)[0];
  manager.dispose();
  const headless = open(true);
  await headless.replySession(child, { text: "review" });
  await headless.waitForAgentTreeIdle(root);
  headless.dispose();
  limits.maxDepth = 2;
  const interactive = open();
  await interactive.replySession(child, { text: "more" });
  await interactive.waitForAgentTreeIdle(root);
  assert.deepEqual(requests, [
    { docs: false, schema: false, questions: true },
    { docs: false, schema: false, questions: false },
    { docs: true, schema: true, questions: true },
  ]);
  assert.deepEqual(interactive.listSessionMessages(child)[0], original);
});

test("nested tasks report to the direct parent before returning to lead", async (t) => {
  const first = new Set<string>();
  const { manager } = setup(
    t,
    (input, request) => {
      if (!first.has(input)) {
        first.add(input);
        if (input === "main") return reply("", delegate("a", "review"));
        if (input === "work a") return reply("", delegate("b", "check"));
      }
      return reply(
        request.messages.some((m: any) => m.content?.includes("checked"))
          ? "reviewed"
          : input === "work b"
            ? "checked"
            : "done"
      );
    },
    { maxDepth: 2 }
  );
  const id = await manager.createSession({ text: "main" });
  await manager.waitForAgentTreeIdle(id);
  const tree = manager.listAgentTree(id);
  assert.deepEqual(
    tree.map((e) => e.subagent?.name),
    [undefined, "review", "review/check"]
  );
  assert.equal(manager.getSession(tree[1].id)?.assistantReply, "reviewed");
  const reports = manager.listSessionMessages(id).filter((m) => m.meta?.subagentResult);
  assert.equal(reports.length, 1);
  assert.match(reports[0].content!, /reviewed/);
});

test("delegation enforces sibling uniqueness, depth, and capacity", async (t) => {
  const { manager } = setup(
    t,
    (input, r) => {
      if (r.messages.some((m: any) => m.role === "tool")) return reply("finished");
      return input === "main"
        ? reply("", delegate("a", "sibling"), delegate("b", "sibling"), delegate("c"), delegate("d"))
        : reply("", delegate("blocked"));
    },
    { maxActiveSubagents: 2 }
  );
  const id = await manager.createSession({ text: "main" });
  await manager.waitForAgentTreeIdle(id);
  assert.equal(manager.listAgentTree(id).length, 3);
  const outputs = (id: string) =>
    manager
      .listSessionMessages(id)
      .filter((m) => m.role === "tool")
      .map((m) => m.content)
      .join("");
  assert.match(outputs(id), /Duplicate subagent/);
  assert.match(outputs(id), /Active subagent limit/);
  assert.match(outputs(manager.listAgentTree(id)[1].id), /depth limit/);
});

test("child questions pause delivery until answered", async (t) => {
  const { manager, open } = setup(t, (input, r) => {
    if (!r.messages.some((m: any) => m.role === "tool")) return reply("", input === "main" ? delegate("a") : question);
    return reply("finished");
  });
  const id = await manager.createSession({ text: "main" });
  await manager.waitForAgentTreeIdle(id);
  const child = manager.listAgentTree(id)[1];
  assert.equal(child.status, "waiting_for_user");
  assert.equal(manager.getSession(id)?.status, "waiting_for_agent");
  assert.equal(
    manager.listSessionMessages(id).some((m) => m.meta?.subagentResult),
    false
  );
  manager.dispose();
  const restored = open();
  restored.setActiveSessionId(id);
  assert.equal(restored.getSession(id)?.status, "waiting_for_agent");
  await restored.replySession(child.id, { text: "A", isAnswers: true });
  await restored.waitForAgentTreeIdle(id);
  assert.equal(restored.getSession(id)?.status, "completed");
  assert.equal(restored.listSessionMessages(id).filter((m) => m.meta?.subagentResult).length, 1);
});

test("subagent limits resolve per field", () => {
  const defaults = { model: "m", baseURL: "url" };
  assert.deepEqual(resolveSettingsSources(null, null, defaults, {}).subagent, { maxDepth: 1, maxActiveSubagents: 8 });
  assert.deepEqual(
    resolveSettingsSources(
      { subagent: { maxDepth: 2, maxActiveSubagents: 4 } },
      { subagent: { maxDepth: 0, maxActiveSubagents: -1 } },
      defaults,
      {}
    ).subagent,
    { maxDepth: 0, maxActiveSubagents: 4 }
  );
});

test("a parent waiting for input recovers all child runs exactly once", async (t) => {
  let turn = 0;
  let childTurn = 0;
  const { manager, open, indexPath } = setup(t, (input) => {
    if (input === "main") return ++turn === 1 ? reply("", delegate("a"), question) : reply("summary");
    return reply(++childTurn === 1 ? "original answer" : "later answer");
  });
  const id = await manager.createSession({ text: "main" });
  await manager.waitForAgentTreeIdle(id);
  const [parent, child] = manager.listAgentTree(id);
  assert.equal(parent.status, "waiting_for_user");
  assert.equal(child.subagent?.delivery, "ready");
  // Emulate the old single-result index before the child is continued.
  const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  const legacy = index.entries.find((entry: SessionEntry) => entry.id === child.id).subagent;
  legacy.pendingResult = legacy.pendingResults[0].content;
  delete legacy.pendingResults;
  delete legacy.runId;
  fs.writeFileSync(indexPath, JSON.stringify(index));
  await manager.replySession(child.id, { text: "more" });
  const beforeDelivery = manager.getSession(child.id)?.subagent;
  manager.dispose();
  const restored = open();
  restored.setActiveSessionId(id);
  assert.equal(restored.isSessionRunning(id), false);
  await restored.replySession(id, { text: "A", isAnswers: true });
  await restored.waitForAgentTreeIdle(id);
  restored.setActiveSessionId(child.id);
  restored.setActiveSessionId(id);
  const results = restored.listSessionMessages(id).filter((m) => m.meta?.subagentResult);
  assert.equal(results.length, 2);
  assert.match(results[0].content!, /original answer/);
  assert.match(results[1].content!, /later answer/);
  assert.notEqual(results[0].meta?.subagentResult?.runId, results[1].meta?.subagentResult?.runId);
  assert.equal(restored.getSession(child.id)?.subagent?.delivery, undefined);
  // Replay a stale index after both messages were already written.
  restored.dispose();
  const stale = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  stale.entries.find((entry: SessionEntry) => entry.id === child.id).subagent = beforeDelivery;
  fs.writeFileSync(indexPath, JSON.stringify(stale));
  const replay = open();
  replay.setActiveSessionId(id);
  await replay.waitForAgentTreeIdle(id);
  assert.equal(replay.getSession(id)?.status, "completed");
  assert.equal(replay.getSession(child.id)?.subagent?.delivery, undefined);
  assert.equal(turn, 2);
});

test("interrupting a worker reports to its parent, interrupting lead cancels the tree", async (t) => {
  let turns = 0;
  const { manager } = setup(t, (input) => {
    if (input === "main") return ++turns === 1 ? reply("", delegate("a"), delegate("b")) : reply("waiting");
    return new Promise(() => {});
  });
  const id = await manager.createSession({ text: "main" });
  const [, first, second] = manager.listAgentTree(id);
  manager.interruptSession(first.id);
  await manager.waitForSessionIdle(first.id).catch(() => {});
  await manager.waitForSessionIdle(id);
  assert.equal(manager.getSession(first.id)?.status, "interrupted");
  assert.ok(manager.isSessionRunning(second.id));
  assert.equal(manager.getSession(id)?.status, "waiting_for_agent");
  assert.ok(manager.listSessionMessages(id).some((m) => m.meta?.subagentResult?.sessionId === first.id));
  manager.interruptSession(id);
  await manager.waitForAgentTreeIdle(id);
  assert.equal(manager.getSession(second.id)?.status, "interrupted");
  assert.equal(manager.getSession(id)?.status, "interrupted");
});

test("a resumed child reopens an interrupted tree, even after another stop and a restart", async (t) => {
  let mainTurns = 0;
  const started = deferred();
  const finish = deferred();
  const { manager, open, indexPath } = setup(t, async (input, request) => {
    if (input === "main") {
      if (++mainTurns === 1) return reply("", delegate("first"), delegate("second"));
      return reply(request.messages.at(-1).content?.includes("fresh") ? "summary" : "waiting");
    }
    if (request.messages.at(-1).content === "again") {
      started.resolve();
      await finish.promise;
      return reply("fresh");
    }
    return new Promise(() => {});
  });
  const id = await manager.createSession({ text: "main" });
  const [, first, second] = manager.listAgentTree(id);
  manager.interruptSession(id);
  await manager.waitForAgentTreeIdle(id);
  assert.equal(mainTurns, 2);
  const retry = manager.replySession(first.id, { text: "/continue" });
  await t.waitFor(() => assert.equal(manager.getSession(first.id)?.status, "processing"), { timeout: 10000 });
  assert.equal(manager.getSession(id)?.status, "waiting_for_agent");
  assert.equal(manager.getQueuePausedReason(id), undefined);
  assert.equal(manager.getSession(second.id)?.status, "interrupted");
  manager.interruptSession(id);
  await retry.catch((error) => assert.equal(error.name, "AbortError"));
  await manager.waitForAgentTreeIdle(id);
  assert.equal(manager.getSession(id)?.status, "interrupted");
  assert.equal(mainTurns, 2);
  manager.dispose();
  const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  const stopped = index.entries.find((entry: SessionEntry) => entry.id === first.id).subagent;
  assert.equal(stopped.delivery, undefined);
  delete stopped.runId;
  stopped.delivery = "ready";
  stopped.pendingResult = "Subagent first interrupted\ninterrupted";
  fs.writeFileSync(indexPath, JSON.stringify(index));
  const restored = open();
  restored.setActiveSessionId(first.id);
  assert.equal(restored.getSession(id)?.status, "interrupted");
  assert.equal(restored.getSession(first.id)?.subagent?.delivery, undefined);
  const next = restored.replySession(first.id, { text: "again" });
  await started.promise;
  assert.equal(restored.getSession(id)?.status, "waiting_for_agent");
  finish.resolve();
  await next;
  await restored.waitForAgentTreeIdle(id);
  assert.equal(restored.getSession(id)?.assistantReply, "summary");
  assert.equal(restored.getSession(id)?.status, "completed");
  assert.equal(restored.getActiveSessionId(), first.id);
  assert.equal(mainTurns, 3);
  const results = restored.listSessionMessages(id).filter((message) => message.meta?.subagentResult);
  assert.equal(results.length, 1);
  assert.match(results[0].content!, /fresh/);
});

test("reused provider call IDs still link two separate child results, including a refusal", async (t) => {
  let turns = 0;
  const { manager } = setup(t, (input) => {
    if (input !== "main") return { choices: [{ message: { refusal: "Unable to complete this task" } }] };
    return ++turns <= 2 ? reply("", delegate("call_0")) : reply("summary");
  });
  const root = await manager.createSession({ text: "main" });
  await manager.waitForAgentTreeIdle(root);
  const children = manager.listAgentTree(root).slice(1);
  assert.equal(manager.getSession(root)?.status, "completed");
  assert.equal(children.length, 2);
  assert.equal(new Set(children.map((child) => child.subagent?.toolCallId)).size, 2);
  const notices = manager.listSessionMessages(root).filter((m) => m.meta?.subagentResult);
  assert.equal(notices.length, 2);
  assert.ok(notices.every((message) => message.content?.includes("Unable to complete this task")));
});

test("a zero depth disables both discovery and dispatch", async (t) => {
  const { manager } = setup(
    t,
    (_input, request) => {
      assert.ok(!request.tools.some((tool: any) => tool.function.name === "subagent"));
      assert.doesNotMatch(request.messages[0].content, /## Subagent/);
      return request.messages.some((m: any) => m.role === "tool") ? reply("done") : reply("", delegate("a"));
    },
    { maxDepth: 0 }
  );
  const root = await manager.createSession({ text: "main" });
  assert.equal(manager.getSession(root)?.assistantReply, "done");
  assert.equal(manager.listAgentTree(root).length, 1);
  assert.match(
    manager.listSessionMessages(root).find((message) => message.role === "tool")?.content ?? "",
    /depth limit/
  );
});

test("manual follow-ups wake each ancestor with a fresh result", async (t) => {
  const started = deferred();
  const finish = deferred();
  const { manager, updates } = setup(
    t,
    async (input, request) => {
      if (request.messages.at(-1).content === "follow up") {
        started.resolve();
        await finish.promise;
        return reply("manual answer");
      }
      if (request.messages.at(-1).content?.includes("manual answer")) return reply("processed manual answer");
      if (request.messages.some((m: any) => m.role === "tool")) return reply("done");
      if (input === "main") return reply("", delegate("worker"));
      return input === "work worker" ? reply("", delegate("reviewer")) : reply("review");
    },
    { maxDepth: 2 }
  );
  const root = await manager.createSession({ text: "main" });
  await manager.waitForAgentTreeIdle(root);
  const [lead, worker, reviewer] = manager.listAgentTree(root);
  const results = (id: string) => manager.listSessionMessages(id).filter((message) => message.meta?.subagentResult);
  updates.length = 0;
  const running = manager.replySession(reviewer.id, { text: "follow up" });
  await started.promise;
  manager.setActiveSessionId(root);
  for (const entry of [lead, worker]) {
    assert.equal(manager.getSession(entry.id)?.status, "waiting_for_agent");
    assert.equal(manager.isSessionRunning(entry.id), false);
    assert.ok(updates.some((e) => e.id === entry.id && e.status === "waiting_for_agent"));
  }
  finish.resolve();
  await running;
  await manager.waitForAgentTreeIdle(root);
  for (const entry of [lead, worker]) {
    assert.equal(manager.getSession(entry.id)?.status, "completed");
    assert.equal(manager.getSession(entry.id)?.assistantReply, "processed manual answer");
    assert.ok(updates.some((e) => e.id === entry.id && e.status === "processing"));
    assert.ok(updates.some((e) => e.id === entry.id && e.status === "completed"));
    assert.equal(results(entry.id).length, 2);
    assert.match(results(entry.id)[1].content!, /manual answer/);
  }
  await manager.replySession(reviewer.id, { text: "follow up" });
  await manager.waitForAgentTreeIdle(root);
  for (const entry of [lead, worker]) {
    const links = results(entry.id).map((m) => m.meta!.subagentResult!);
    assert.equal(links.length, 3);
    assert.equal(new Set(links.map((link) => link.runId)).size, 3);
  }
  assert.equal(manager.getActiveSessionId(), reviewer.id);
});

test("interrupting a nested delegation clears the root wait after its result", async (t) => {
  const { manager } = setup(
    t,
    (input, r) => {
      if (r.messages.some((m: any) => m.role === "tool")) return reply("done");
      if (input === "main") return reply("", delegate("worker"));
      if (input === "work worker") return reply("", delegate("reviewer"));
      return reply("", question);
    },
    { maxDepth: 2 }
  );
  const root = await manager.createSession({ text: "main" });
  await manager.waitForAgentTreeIdle(root);
  const [lead, worker, reviewer] = manager.listAgentTree(root);
  assert.equal(lead.status, "waiting_for_agent");
  assert.equal(worker.status, "waiting_for_agent");
  assert.equal(reviewer.status, "waiting_for_user");
  manager.interruptSession(worker.id);
  await manager.waitForAgentTreeIdle(root);
  assert.equal(manager.getSession(root)?.status, "completed");
  assert.equal(manager.getSession(worker.id)?.status, "interrupted");
  assert.equal(manager.getSession(reviewer.id)?.status, "interrupted");
});

test("recovering manual turns preserves pending approvals but clears abandoned work", (t) => {
  const { manager, indexPath } = setup(t, () => assert.fail("manual recovery must not request a completion"));
  const child = (name: string, status: string) => ({
    id: name,
    status,
    subagent: { name, description: name, toolCallId: name, parentSessionId: "root", rootSessionId: "root", depth: 1 },
  });
  fs.mkdirSync(path.dirname(indexPath), { recursive: true });
  fs.writeFileSync(
    indexPath,
    JSON.stringify({
      version: 1,
      entries: [
        { id: "root", status: "completed" },
        child("abandoned", "processing"),
        child("approval", "ask_permission"),
        { id: "stale", status: "waiting_for_agent" },
      ],
    })
  );
  manager.setActiveSessionId("root");
  assert.equal(manager.getSession("abandoned")?.status, "interrupted");
  assert.equal(manager.getSession("approval")?.status, "ask_permission");
  assert.equal(manager.getSession("root")?.status, "waiting_for_agent");
  assert.equal(manager.getSession("stale")?.status, "completed");
  const persisted = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  assert.equal(persisted.entries[0].status, "waiting_for_agent");
  manager.denySessionPermission("approval");
  assert.equal(manager.getSession("root")?.status, "completed");
  assert.equal(manager.isSessionRunning("root"), false);
});
