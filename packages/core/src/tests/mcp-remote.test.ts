import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { McpManager } from "../mcp/mcp-manager";
import { createRemoteClient } from "../mcp/mcp-remote-client";

async function startRemote(t: TestContext, type: "http" | "sse") {
  let stream: ServerResponse | undefined;
  const headers: string[] = [];
  const requests: string[] = [];
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const server = createServer(async (request, response) => {
    headers.push(request.headers.authorization ?? "");
    if (request.url === "/hang") return;
    if (request.url === "/fail") {
      response.writeHead(403).end("secret");
      return;
    }
    if (request.method === "GET") {
      if (type !== "sse") {
        response.writeHead(405).end();
        return;
      }
      stream = response;
      stream.writeHead(200, { "Content-Type": "text/event-stream" });
      stream.write("event: endpoint\ndata: /messages\n\n");
      return;
    }
    if (request.method === "DELETE") {
      requests.push("DELETE");
      response.writeHead(204).end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    const { id, method, params } = JSON.parse(body);
    requests.push(method);
    if (id === undefined || type === "sse") response.writeHead(202).end();
    if (id === undefined) return;
    let result;
    switch (method) {
      case "initialize":
        result = {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {}, prompts: {}, resources: {} },
          serverInfo: { name: "test", version: "1" },
        };
        break;
      case "tools/list":
        result = params.cursor
          ? { tools: [{ name: "hang", inputSchema: { type: "object" } }] }
          : { tools: [{ name: "echo", inputSchema: { type: "object" } }], nextCursor: "second" };
        break;
      case "tools/call":
        if (params.name === "hang") {
          markStarted();
          return;
        }
        result = { content: [{ type: "text", text: params.arguments.text }] };
        break;
      case "prompts/list":
        result = { prompts: [{ name: "explain" }] };
        break;
      case "prompts/get":
        result = { messages: [{ role: "user", content: { type: "text", text: params.arguments.topic } }] };
        break;
      case "resources/list":
        result = { resources: [{ uri: "test://resource", name: "data" }] };
        break;
      case "resources/read":
        result = { contents: [{ uri: params.uri, text: "value" }] };
        break;
      default:
        response.end();
        return;
    }
    const message = JSON.stringify({ jsonrpc: "2.0", id, result });
    if (type === "sse") {
      stream!.write(`event: message\ndata: ${message}\n\n`);
    } else {
      response.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "test" }).end(message);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { url: `http://127.0.0.1:${address.port}`, headers, requests, started };
}

test("SSE startup times out even if the server never sends an endpoint", { timeout: 3000 }, async (t) => {
  const remote = await startRemote(t, "sse");
  const client = createRemoteClient(
    { type: "sse", url: remote.url + "/hang" },
    () => {},
    () => {}
  );
  t.after(() => client.disconnect());
  await assert.rejects(client.connect(50), /timed out/i);
});

for (const type of ["http", "sse"] as const) {
  test(
    `MCP ${type} supports headers, pagination, cancellation, prompts, resources and reconnect`,
    { timeout: 10000 },
    async (t) => {
      const remote = await startRemote(t, type);
      const manager = new McpManager();
      t.after(() => manager.disconnect());
      const headers = { Authorization: "Bearer secret" };
      await manager.initialize({
        broken: { type, url: remote.url + "/fail", headers },
        service: { type, url: remote.url, headers },
      });
      const [broken, ready] = manager.getStatus();
      assert.equal(broken.status, "failed");
      assert.doesNotMatch(broken.error!, /secret/);
      assert.equal(ready.status, "ready", ready.error);
      assert.deepEqual(ready.tools, ["mcp__service__echo", "mcp__service__hang"]);
      assert.equal((await manager.executeMcpTool(ready.tools[0], { text: "ok" })).output, "ok");
      assert.equal((await manager.getMcpPrompt(ready.prompts[0], { topic: "hello" })).output, "[user] hello");
      assert.equal((await manager.readMcpResource(ready.resources[0], "test://resource")).output, "value");
      const abort = new AbortController();
      const pending = manager.executeMcpTool(ready.tools[1], {}, 5000, abort.signal);
      await remote.started;
      abort.abort();
      await assert.rejects(pending, { name: "AbortError" });
      const timedOut = await manager.executeMcpTool(ready.tools[1], {}, 50);
      assert.match(timedOut.error!, /timed out/i);
      await manager.reconnect("service");
      assert.equal(manager.getStatus()[1].status, "ready");
      assert.equal((await manager.executeMcpTool(ready.tools[0], { text: "back" })).output, "back");
      assert.ok(remote.requests.includes("notifications/cancelled"));
      if (type === "http") assert.ok(remote.requests.includes("DELETE"));
      assert.ok(remote.headers.every((value) => value === "Bearer secret"));
      manager.disconnect();
      assert.deepEqual(manager.getStatus(), []);
    }
  );
}
