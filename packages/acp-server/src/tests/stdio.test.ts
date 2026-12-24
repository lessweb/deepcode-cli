import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Readable, Writable } from "node:stream";
import { ClientApp, methods, ndJsonStream, type SessionUpdate } from "@agentclientprotocol/sdk";
import { getProjectCode, type SessionsIndex } from "@vegamo/deepcode-core";

const cli = fileURLToPath(new URL("../../../cli/dist/cli.js", import.meta.url));

test(
  "packaged CLI runs ACP over stdio with local model, permissions, file edits, history and cancellation",
  { timeout: 120000 },
  async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "deepcode-acp-"));
    const cwd = path.join(home, "work");
    fs.mkdirSync(cwd);
    const target = path.join(cwd, "result.txt");
    const review = path.join(cwd, "review.txt");
    const indexPath = path.join(home, ".deepcode", "projects", getProjectCode(cwd), "sessions-index.json");
    const sessions = () => (JSON.parse(fs.readFileSync(indexPath, "utf8")) as SessionsIndex).entries;
    const status = (name?: string) => sessions().find((entry) => entry.subagent?.name === name)?.status;
    const calls: string[] = [];
    let stage = 0;
    let hold = false;
    let delegating = false;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => (started = resolve));
    let childStarted!: () => void;
    const childBlocked = new Promise<void>((resolve) => (childStarted = resolve));
    const server = http.createServer(async (req, res) => {
      if (req.method === "GET") {
        res.end('{"data":[]}');
        return;
      }
      let data = "";
      for await (const chunk of req) data += chunk;
      const body = JSON.parse(data);
      if (!body.stream) {
        res.end(JSON.stringify({ choices: [{ message: { content: "Title" } }] }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const part = (delta: object, finish_reason: string | null = null) =>
        res.write(
          "data: " +
            JSON.stringify({
              choices: [{ index: 0, delta, finish_reason }],
              usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
            }) +
            "\n\n"
        );
      const tool = (name: string, args: object) =>
        part(
          {
            tool_calls: [
              { index: 0, id: "call-" + stage, type: "function", function: { name, arguments: JSON.stringify(args) } },
            ],
          },
          "tool_calls"
        );
      if (!body.tools) part({ content: '{"skillNames":[]}' }, "stop");
      else {
        calls.push(body.model);
        if (hold) {
          started();
          return;
        }
        stage++;
        if (delegating) {
          const last = body.messages.at(-1);
          const worker = body.messages.some(
            (message: { role: string; content: string }) => message.role === "user" && message.content === "child task"
          );
          if (last.content === "hold child") {
            tool("subagent", { name: "blocked", description: "Wait", prompt: "blocked child" });
          } else if (last.content === "blocked child") {
            childStarted();
            return;
          } else if (last.content === "hold parent") {
            part({ content: "awaiting parent reply" }, "stop");
          } else if (last.content?.includes("awaiting parent reply")) {
            return;
          } else if (last.content === "retry child") {
            part({ content: "new child result" }, "stop");
          } else if (last.content?.includes("new child result")) {
            part({ content: "resumed summary" }, "stop");
          } else if (last.content === "hold approval") {
            tool("subagent", { name: "editor", description: "Edit file", prompt: "pending write" });
          } else if (last.content === "pending write") {
            tool("write", { file_path: review, content: "unapproved" });
          } else if (last.content === "ask child") {
            tool("subagent", { name: "questioner", description: "Ask", prompt: "pending question" });
          } else if (last.content === "pending question") {
            tool("AskUserQuestion", {
              questions: [{ question: "Which?", multiSelect: true, options: [{ label: "A" }, { label: "B" }] }],
            });
          } else if (last.content === "delegate") {
            tool("subagent", { description: "Check file", name: "reviewer", prompt: "child task" });
          } else if (worker && last.role !== "tool") {
            tool("write", { file_path: review, content: "reviewed" });
          } else if (worker) {
            part({ content: "private child reply" }, "stop");
          } else if (JSON.stringify(body.messages).includes("private child reply")) {
            part({ content: "parent summary" }, "stop");
          } else {
            part({ content: "delegated" }, "stop");
          }
        } else if (stage === 1) tool("write", { file_path: target, content: "ok" });
        else if (stage === 2)
          tool("AskUserQuestion", {
            questions: [{ question: "Color?", options: [{ label: "Red" }, { label: "Blue" }] }],
          });
        else if (stage === 4) part({ content: "<proposed_plan>Run echo</proposed_plan>" }, "stop");
        else if (stage === 5) tool("bash", { command: "echo acp-shell" });
        else {
          part({ reasoning_content: "Thinking" });
          part({ content: "Do" });
          part({ content: "ne" }, "stop");
        }
      }
      res.end("data: [DONE]\n\n");
    });
    t.after(() => {
      server.closeAllConnections();
      server.close();
      fs.rmSync(home, { recursive: true, force: true });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const settings = path.join(home, "test.json");
    fs.writeFileSync(
      settings,
      JSON.stringify({
        telemetryEnabled: false,
        permissions: { defaultMode: "askAll" },
        env: { API_KEY: "test", BASE_URL: "http://127.0.0.1:" + address.port + "/v1" },
      })
    );
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    for (const key of Object.keys(env)) if (key.startsWith("DEEPCODE_")) delete env[key as keyof typeof env];
    const child = spawn(process.execPath, [cli, "acp", "--settings", settings], { cwd, env, stdio: "pipe" });
    t.after(() => {
      if (child.exitCode === null) child.kill();
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const updates: SessionUpdate[] = [];
    const approvals: string[] = [];
    let releaseApproval!: () => void;
    const pendingApproval = new Promise<void>((resolve) => (releaseApproval = resolve));
    const connection = new ClientApp()
      .onNotification(methods.client.session.update, ({ params }) => {
        updates.push(params.update);
      })
      .onRequest(methods.client.session.requestPermission, async ({ params }) => {
        approvals.push(params.toolCall.title ?? "");
        if (params.toolCall.title?.startsWith("editor — ")) {
          await pendingApproval;
          return { outcome: { outcome: "cancelled" as const } };
        }
        return { outcome: { outcome: "selected" as const, optionId: params.options[0].optionId } };
      })
      .onRequest(methods.client.fs.writeTextFile, ({ params }) => {
        assert.equal(params.path, delegating ? review : target);
        fs.writeFileSync(params.path, params.content);
        return {};
      })
      .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
    const api = methods.agent.session,
      agent = connection.agent;
    try {
      const init = await agent.request(methods.agent.initialize, {
        protocolVersion: 1,
        clientCapabilities: { fs: { writeTextFile: true } },
      });
      assert.equal(init.agentCapabilities?.loadSession, true);
      const { sessionId } = await agent.request(api.new, { cwd, mcpServers: [] });
      await agent.request(api.setConfigOption, { sessionId, configId: "model", value: "deepseek-v4-pro" });
      const prompt = (text: string) => agent.request(api.prompt, { sessionId, prompt: [{ type: "text", text }] });
      const result = await prompt("write file");
      assert.equal(result.stopReason, "end_turn");
      assert.equal(fs.readFileSync(target, "utf8"), "ok");
      assert.equal(calls.length, 3);
      assert.ok(calls.every((model) => model === "deepseek-v4-pro"));
      assert.ok(approvals.includes("Color?"));
      assert.equal(approvals.length, 2);
      assert.ok(
        updates.some(
          (u) =>
            u.sessionUpdate === "tool_call_update" &&
            u.content?.some((c) => c.type === "diff" && c.oldText === null && c.newText === "ok")
        )
      );
      const chunks = updates.flatMap((u) =>
        u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" ? [u.content.text] : []
      );
      assert.deepEqual(chunks, ["Do", "ne"]);
      assert.ok(updates.some((u) => u.sessionUpdate === "agent_thought_chunk"));
      assert.equal((await agent.request(api.list, { cwd })).sessions[0].sessionId, sessionId);
      await agent.request(api.close, { sessionId });
      updates.length = 0;
      await agent.request(api.load, { cwd, sessionId, mcpServers: [] });
      assert.ok(updates.some((u) => u.sessionUpdate === "user_message_chunk"));
      const fork = await agent.request(api.fork, { sessionId, cwd, mcpServers: [] });
      assert.notEqual(fork.sessionId, sessionId);
      await agent.request(api.delete, { sessionId: fork.sessionId });
      await agent.request(api.close, { sessionId });
      updates.length = 0;
      await agent.request(api.resume, { cwd, sessionId, mcpServers: [] });
      assert.ok(!updates.some((u) => u.sessionUpdate === "user_message_chunk"));
      await agent.request(api.setMode, { sessionId, modeId: "plan" });
      const planned = await prompt("plan");
      assert.equal(planned.stopReason, "end_turn");
      assert.ok(updates.some((u) => u.sessionUpdate === "current_mode_update" && u.currentModeId === "default"));
      assert.ok(
        updates.some(
          (u) =>
            u.sessionUpdate === "tool_call_update" &&
            u.toolCallId === "call-5" &&
            u.status === "completed" &&
            JSON.stringify(u.rawOutput).includes("acp-shell")
        )
      );
      hold = true;
      const waiting = prompt("wait");
      await blocked;
      await assert.rejects(prompt("concurrent"), { code: -32600 });
      await agent.notify(api.cancel, { sessionId });
      assert.equal((await waiting).stopReason, "cancelled");
      hold = false;
      assert.equal((await prompt("next")).stopReason, "end_turn");
      updates.length = 0;
      delegating = true;
      assert.equal((await prompt("delegate")).stopReason, "end_turn");
      assert.equal(fs.readFileSync(review, "utf8"), "reviewed");
      assert.ok(approvals.some((title) => title.startsWith("reviewer")));
      const replies = updates.flatMap((u) =>
        u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" ? [u.content.text] : []
      );
      assert.equal(replies.at(-1), "parent summary");
      assert.ok(!replies.includes("private child reply"));
      assert.deepEqual(
        (await agent.request(api.list, { cwd })).sessions.map((row) => row.sessionId),
        [sessionId]
      );
      const delegated = prompt("hold child");
      await childBlocked;
      await t.waitFor(() => assert.equal(status(), "waiting_for_agent"), { timeout: 10000 });
      await agent.notify(api.cancel, { sessionId });
      assert.equal((await delegated).stopReason, "cancelled");
      assert.equal(status(), "interrupted");
      assert.equal(status("blocked"), "interrupted");

      const workerId = sessions().find((entry) => entry.subagent?.name === "blocked")!.id;
      await agent.request(api.resume, { sessionId: workerId, cwd, mcpServers: [] });
      const followUp = (text: string) =>
        agent.request(api.prompt, { sessionId: workerId, prompt: [{ type: "text", text }] });
      const resumed = followUp("blocked child");
      await t.waitFor(() => assert.equal(status("blocked"), "processing"), { timeout: 10000 });
      assert.equal(status(), "waiting_for_agent");
      await agent.notify(api.cancel, { sessionId });
      assert.equal((await resumed).stopReason, "cancelled");
      assert.equal(status(), "interrupted");
      assert.equal(status("blocked"), "interrupted");
      assert.equal((await followUp("retry child")).stopReason, "end_turn");
      assert.equal(status(), "completed");
      assert.equal(sessions().find((entry) => entry.id === sessionId)?.assistantReply, "resumed summary");
      const autoReply = followUp("hold parent");
      await t.waitFor(() => assert.equal(status(), "processing"), { timeout: 10000 });
      assert.equal(status("blocked"), "completed");
      await agent.notify(api.cancel, { sessionId: workerId });
      assert.equal((await autoReply).stopReason, "cancelled");
      assert.equal(status(), "interrupted");
      assert.equal(status("blocked"), "completed");
      await agent.request(api.close, { sessionId: workerId });

      const approving = prompt("hold approval");
      await t.waitFor(() => assert.ok(approvals.some((title) => title.startsWith("editor — "))), { timeout: 10000 });
      assert.equal(status(), "waiting_for_agent");
      assert.equal(status("editor"), "ask_permission");
      await agent.notify(api.cancel, { sessionId });
      assert.equal((await approving).stopReason, "cancelled");
      releaseApproval();
      assert.equal(status(), "interrupted");
      assert.equal(status("editor"), "interrupted");
      assert.equal(fs.readFileSync(review, "utf8"), "reviewed");

      // Legacy clients answer multi-select questions in the next prompt.
      assert.equal((await prompt("ask child")).stopReason, "end_turn");
      assert.equal(status(), "waiting_for_agent");
      assert.equal(status("questioner"), "waiting_for_user");
      await agent.notify(api.cancel, { sessionId });
      await t.waitFor(() => assert.equal(status("questioner"), "interrupted"), { timeout: 10000 });
      assert.equal(status(), "interrupted");
      assert.equal(status("reviewer"), "completed");
      assert.equal((await prompt("next")).stopReason, "end_turn");
      assert.equal(status(), "completed");
      await agent.request(api.close, { sessionId });
      await agent.request(api.delete, { sessionId });
      assert.deepEqual((await agent.request(api.list, { cwd })).sessions, []);
      const exit = once(child, "exit");
      child.stdin.end();
      assert.equal((await exit)[0], 0);
      for (const line of stdout.trim().split("\n")) assert.equal(JSON.parse(line).jsonrpc, "2.0");
    } catch (error) {
      t.diagnostic(JSON.stringify({ stderr, stdout: stdout.slice(-2200) }));
      throw error;
    }
  }
);
