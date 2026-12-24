import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AgentApp, ClientApp, methods, type NewSessionRequest, type SessionUpdate } from "@agentclientprotocol/sdk";
import { getProjectCode } from "@vegamo/deepcode-core";
import { createServer } from "../index";
import { Interactions } from "../interactions";
import { promptContent, planEntries } from "../messages";
import { mcpConfig } from "../config";

test("auth can be configured after initialization and session configuration is isolated", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-config-"));
  const before = { ...process.env };
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  for (const key of Object.keys(process.env)) if (key.startsWith("DEEPCODE_")) delete process.env[key];
  const server = createServer({ version: "test" });
  t.after(async () => {
    await server.dispose();
    delete process.env.DEEPCODE_API_KEY;
    if (before.USERPROFILE === undefined) delete process.env.USERPROFILE;
    Object.assign(process.env, before);
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const updates: SessionUpdate[] = [];
  const client = new ClientApp().onNotification(methods.client.session.update, ({ params }) => {
    updates.push(params.update);
  });
  await client.connectWith(server.app, async (agent) => {
    const api = methods.agent.session;
    const init = await agent.request(methods.agent.initialize, { protocolVersion: 1 });
    assert.equal(init.agentInfo?.version, "test");
    assert.equal(init.agentCapabilities?.mcpCapabilities?.sse, true);
    const params: NewSessionRequest = { cwd, mcpServers: [] };
    await assert.rejects(agent.request(api.new, params), { code: -32000 });
    await assert.rejects(agent.request(methods.agent.authenticate, { methodId: "unknown" }), { code: -32602 });
    process.env.DEEPCODE_API_KEY = "dummy";
    await agent.request(methods.agent.authenticate, { methodId: "plus" });
    const other = path.join(cwd, "other");
    fs.mkdirSync(other);
    const [a, b] = await Promise.all([
      agent.request(api.new, params),
      agent.request(api.new, { cwd: other, mcpServers: [] }),
    ]);
    assert.notEqual(a.sessionId, b.sessionId);
    const sessionId = a.sessionId;
    await agent.request(api.setMode, { sessionId, modeId: "plan" });
    await agent.request("session/set_model", { sessionId, modelId: "deepseek-v4-pro" });
    const config = async (id: string) =>
      agent.request(api.setConfigOption, { sessionId: id, configId: "thinking", value: "on" });
    const first = (await config(sessionId)).configOptions;
    assert.equal(first.find((o) => o.id === "mode")?.currentValue, "plan");
    assert.equal(first.find((o) => o.id === "model")?.currentValue, "deepseek-v4-pro");
    assert.equal((await config(b.sessionId)).configOptions.find((o) => o.id === "mode")?.currentValue, "default");
    await assert.rejects(agent.request(api.setMode, { sessionId, modeId: "invalid" }), { code: -32602 });
    await agent.request(api.prompt, { sessionId, prompt: [{ type: "text", text: "/skills" }] });
    assert.ok(updates.some((update) => update.sessionUpdate === "agent_message_chunk"));
    assert.deepEqual((await agent.request(api.list, { cwd })).sessions, []);
    await agent.request(api.close, { sessionId });
    await assert.rejects(agent.request(api.prompt, { sessionId, prompt: [{ type: "text", text: "test" }] }), {
      code: -32602,
    });
    const index = path.join(cwd, ".deepcode", "projects", getProjectCode(cwd), "sessions-index.json");
    const entries = Array.from({ length: 51 }, () => ({
      id: crypto.randomUUID(),
      summary: "title",
      updateTime: new Date().toISOString(),
    }));
    fs.mkdirSync(path.dirname(index), { recursive: true });
    fs.writeFileSync(index, JSON.stringify({ version: 1, originalPath: cwd, entries }));
    const page = await agent.request(api.list, { cwd });
    assert.equal(page.sessions.length, 50);
    assert.equal((await agent.request(api.list, { cwd, cursor: page.nextCursor })).sessions.length, 1);
    assert.equal((await agent.request(api.list, { cwd: other })).sessions.length, 0);
    await assert.rejects(agent.request(api.load, { ...params, cwd: other, sessionId: entries[0].id }), {
      code: -32602,
    });
  });
});
test("permission replies grant only selected project scopes and support explicit denial", async () => {
  let count = 0;
  const client = new ClientApp().onRequest(methods.client.session.requestPermission, ({ params }) => {
    const optionId = count++ === 0 ? "always" : "deny";
    assert.ok(params.options.some((item) => item.optionId === optionId));
    return { outcome: { outcome: "selected" as const, optionId } };
  });
  await new AgentApp().connectWith(client, async (ctx) => {
    const interactions = new Interactions(ctx, "s", false, new AbortController().signal);
    const reply = await interactions.permissions([
      { toolCallId: "a", name: "write", command: "file", scopes: ["write-in-cwd"] },
      { toolCallId: "b", name: "bash", command: "cmd", scopes: ["unknown"] },
    ]);
    assert.deepEqual(reply, {
      permissions: [
        { toolCallId: "a", permission: "allow" },
        { toolCallId: "b", permission: "deny" },
      ],
      alwaysAllows: ["write-in-cwd"],
    });
  });
});
test("cancelling a pending approval never grants permission", async () => {
  const controller = new AbortController();
  const client = new ClientApp().onRequest(methods.client.session.requestPermission, () => {
    controller.abort();
    return { outcome: { outcome: "selected" as const, optionId: "once" } };
  });
  await new AgentApp().connectWith(client, async (ctx) => {
    const interactions = new Interactions(ctx, "s", false, controller.signal);
    await assert.rejects(
      interactions.permissions([{ toolCallId: "a", name: "write", command: "file", scopes: ["write-in-cwd"] }]),
      { name: "AbortError" }
    );
  });
});
test("native form supports multi-select and custom answers, legacy clients can answer in chat", async () => {
  const calls = [
    {
      id: "q",
      type: "function",
      function: {
        name: "AskUserQuestion",
        arguments: JSON.stringify({
          questions: [{ question: "Colors?", multiSelect: true, options: [{ label: "Red" }, { label: "Blue" }] }],
        }),
      },
    },
  ];
  const client = new ClientApp().onRequest(methods.client.elicitation.create, ({ params }) => {
    assert.equal(params.mode, "form");
    return { action: "accept" as const, content: { answer: ["Red", "Blue"], other: "Green" } };
  });
  await new AgentApp().connectWith(client, async (ctx) => {
    const signal = new AbortController().signal;
    const answer = await new Interactions(ctx, "s", true, signal).questions(calls);
    assert.deepEqual(answer, { isAnswers: true, text: "Colors?\nRed, Blue, Green" });
    const fallback = await new Interactions(ctx, "s", false, signal).questions(calls);
    assert.match(String(fallback), /Colors\?[\s\S]*Red/);
    const childQuestion = await new Interactions(ctx, "s", false, signal).questions(calls, "reviewer");
    assert.equal(childQuestion, `reviewer — ${fallback}`);
  });
});
test("maps MCP headers, prompt resources, images, and DeepCode task markers", () => {
  const configs = mcpConfig([
    { name: "r", type: "http", url: "https://example.org/mcp", headers: [{ name: "Authorization", value: "key" }] },
    { name: "s", command: "node", args: [], env: [{ name: "K", value: "v" }] },
  ]);
  assert.deepEqual(configs.r, { type: "http", url: "https://example.org/mcp", headers: { Authorization: "key" } });
  assert.deepEqual(configs.s, { command: "node", args: [], env: { K: "v" } });
  assert.deepEqual(
    promptContent([
      { type: "resource", resource: { uri: "file:///a", text: "embedded" } },
      { type: "resource_link", name: "b", uri: "file:///b" },
      { type: "image", data: "YWJj", mimeType: "image/png" },
    ]),
    { text: "file:///a\nembedded\nfile:///b", imageUrls: ["data:image/png;base64,YWJj"] }
  );
  assert.throws(() => promptContent([{ type: "audio", data: "x", mimeType: "audio/wav" }]), { code: -32602 });
  assert.deepEqual(
    planEntries("- [x] first\n- [>] second\n- [ ] last").map((e) => e.status),
    ["completed", "in_progress", "pending"]
  );
});
