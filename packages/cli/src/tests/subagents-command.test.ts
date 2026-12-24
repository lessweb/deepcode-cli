import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import React from "react";
import { getProjectCode, SessionManager, type SessionManagerOptions, type SessionMessage } from "@vegamo/deepcode-core";
import App from "../ui/views/App";
import { terminal } from "./terminal-helper";

async function harness(
  t: TestContext,
  options: { busy?: boolean; permission?: boolean; initial?: string | true } = {}
) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "deepcode-agent-picker-")));
  t.mock.method(os, "homedir", () => root);
  syncBuiltinESMExports();
  const dir = path.join(root, ".deepcode", "projects", getProjectCode(root));
  fs.mkdirSync(dir, { recursive: true });
  const child = (id: string, name: string, parentSessionId = "root") => ({
    id,
    summary: id + " task",
    status: "completed",
    subagent: {
      rootSessionId: "root",
      parentSessionId,
      name,
      toolCallId: id,
      depth: name.split("/").length,
      description: id + " task",
    },
  });
  const entries = [
    child("nested", "writer/reviewer", "worker"),
    {
      ...child("worker", "writer"),
      ...(options.permission && {
        status: "ask_permission",
        askPermissions: [{ name: "Bash", command: "pwd", scopes: ["read-in-cwd"], toolCallId: "permission" }],
      }),
    },
    { id: "root", summary: "Main conversation", status: "completed" },
    { id: "other", summary: "Other conversation", status: "completed" },
  ];
  fs.writeFileSync(path.join(dir, "sessions-index.json"), JSON.stringify({ version: 1, entries, originalPath: root }));
  const managerRef: { current?: SessionManager } = {};
  t.mock.method(SessionManager.prototype, "initMcpServers", async function (this: SessionManager) {
    managerRef.current = this;
  });
  t.mock.method(SessionManager.prototype, "listSkills", async () => []);
  if (options.busy) t.mock.method(SessionManager.prototype, "isSessionRunning", (id: string) => id === "root");
  const submissions: (string | null)[] = [];
  t.mock.method(SessionManager.prototype, "handleUserPrompt", async function (this: SessionManager) {
    submissions.push(this.getActiveSessionId());
  });
  const h = await terminal(
    t,
    React.createElement(App, { projectRoot: root, resumeSessionId: options.initial ?? "root" }),
    120
  );
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    return fs.promises.rm(root, { recursive: true, force: true, maxRetries: 6 });
  });
  return {
    ...h,
    submissions,
    manager: managerRef.current!,
    async open(command: string) {
      await h.send(command);
      await h.send("\r");
      await h.waitForFrame(command === "/resume" ? /Resume a session/ : /Switch agent/);
    },
  };
}

test("/subagents switches across levels, while /resume lists only main sessions and identifies the current tree", async (t) => {
  const h = await harness(t);
  await h.open("/subagents");
  assert.match(h.frame(), /Main agent.*← current[\s\S]+writer[\s\S]+writer\/reviewer/);
  assert.doesNotMatch(h.frame(), /Other conversation|Del delete|Ctrl\+r rename/);
  await h.send("reviewer");
  assert.doesNotMatch(h.frame(), /Main conversation/);
  await h.send("\r");
  await h.waitForFrame(/Type your message/);
  assert.equal(h.manager.getActiveSessionId(), "nested");
  await h.waitForFrame(/Type your message[\s\S]* · 🤖 writer\/reviewer · \/ commands · \? shortcuts/);
  assert.equal(h.frame().match(/writer\/reviewer/g)?.length, 1);
  await h.open("/subagents");
  assert.match(h.frame(), /Main agent[\s\S]+writer\/reviewer.*← current/);
  assert.equal(h.frame().match(/← current/g)?.length, 1);
  await h.send("\x1b");
  await h.open("/resume");
  assert.match(h.frame(), /Main conversation.*← current main/);
  assert.match(h.frame(), /Other conversation/);
  assert.doesNotMatch(h.frame(), /nested task|worker task/);
  await h.send("\x1b[3~");
  assert.match(h.frame(), /Delete this session and all its subagents/);
  await h.send("\x1b");
  await h.send("\r");
  await h.waitForFrame(/Type your message/);
  assert.equal(h.manager.getActiveSessionId(), "root");
  assert.doesNotMatch(h.frame(), /🤖|writer\/reviewer/);
  await h.open("/resume");
  assert.match(h.frame(), /Main conversation.*← current/);
  assert.doesNotMatch(h.frame(), /← current main/);
  assert.deepEqual(h.submissions, []);
});

test("waiting for an agent animates the status without putting the prompt in queue mode", async (t) => {
  const h = await harness(t);
  const root = h.manager.getSession("root")!;
  const events = h.manager as unknown as SessionManagerOptions;
  events.onSessionEntryUpdated!({ ...root, status: "waiting_for_agent" });
  const spinner = /([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) status: waiting_for_agent/;
  await h.waitForFrame(spinner);
  const first = h.frame().match(spinner)![1];
  await h.waitForFrame(new RegExp(`(?!${first})${spinner.source}`));
  assert.ok(h.rawFrame().includes("\x1b[7m \x1b[27m"), "the empty prompt keeps its cursor across spinner frames");
  await h.send("ab");
  await h.send("\x1b[D");
  const editingFrame = h.frame().match(spinner)![1];
  await h.waitForFrame(new RegExp(`(?!${editingFrame})${spinner.source}`));
  assert.ok(h.rawFrame().includes("\x1b[7mb\x1b[27m"), "the cursor stays on the edited character");
  await h.send("\x05");
  await h.send("\x15");
  assert.match(h.frame(), /\/ commands · \? shortcuts/);
  assert.doesNotMatch(h.frame(), /enter queue/);
  await h.open("/subagents");
  await h.send("\x1b");
  await h.waitForFrame(spinner);
  events.onSessionEntryUpdated!({ ...root, status: "completed" });
  await h.waitForFrame(/status: completed/);
  assert.doesNotMatch(h.frame(), /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] status:/);
  await h.send("x");
  assert.doesNotMatch(h.rawFrame(), /\u001B\[7m/);
});

test("a running main agent can switch to a child approval without mixing sessions", async (t) => {
  const h = await harness(t, { busy: true, permission: true });
  await h.waitForFrame(/writer needs permission.*\/subagents/);
  await h.open("/subagents");
  await h.send("\x1b[B");
  await h.send("\r");
  await h.waitForFrame(/Permission required/);
  assert.equal(h.manager.getActiveSessionId(), "worker");
  assert.ok(h.manager.isSessionRunning("root"));
  const events = h.manager as unknown as SessionManagerOptions;
  const background = {
    id: "hidden",
    sessionId: "root",
    role: "assistant",
    content: "unrelated event",
    visible: true,
  } as SessionMessage;
  events.onAssistantMessage(background, false);
  events.onUserMessage?.({ ...background, role: "user" });
  await h.send("");
  assert.doesNotMatch(h.frame(), /unrelated event/);
  await h.send("\r");
  assert.deepEqual(h.submissions, ["worker"]);
});

test("deleting the current main session from a child closes the entire tree", async (t) => {
  const h = await harness(t, { initial: "nested" });
  await h.open("/resume");
  await h.send("\x1b[3~");
  await h.waitForFrame(/Delete this session and all its subagents/);
  await h.send("\r");
  await h.waitForFrame(/Type your message/);
  assert.equal(h.manager.getActiveSessionId(), null);
  assert.deepEqual(
    h.manager.listSessions().map(({ id }) => id),
    ["other"]
  );
});

test("bare --resume filters out nested sessions", async (t) => {
  const h = await harness(t, { initial: true });
  await h.waitForFrame(/Resume a session/);
  assert.match(h.frame(), /2 total/);
  assert.doesNotMatch(h.frame(), /nested task|worker task|← current/);
});
