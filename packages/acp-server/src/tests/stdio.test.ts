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

const cli = fileURLToPath(new URL("../../../cli/dist/cli.js", import.meta.url));

test(
  "packaged CLI runs ACP over stdio with local model, permissions, file edits, history and cancellation",
  { timeout: 60000 },
  async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "deepcode-acp-"));
    const cwd = path.join(home, "work");
    fs.mkdirSync(cwd);
    const target = path.join(cwd, "result.txt");
    const calls: string[] = [];
    let stage = 0;
    let hold = false;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => (started = resolve));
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
        if (stage === 1) tool("write", { file_path: target, content: "ok" });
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
    const connection = new ClientApp()
      .onNotification(methods.client.session.update, ({ params }) => {
        updates.push(params.update);
      })
      .onRequest(methods.client.session.requestPermission, ({ params }) => {
        approvals.push(params.toolCall.title ?? "");
        return { outcome: { outcome: "selected" as const, optionId: params.options[0].optionId } };
      })
      .onRequest(methods.client.fs.writeTextFile, ({ params }) => {
        assert.equal(params.path, target);
        fs.writeFileSync(target, params.content);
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
