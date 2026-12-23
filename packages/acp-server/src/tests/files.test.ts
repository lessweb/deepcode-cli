import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentApp, ClientApp, methods, RequestError } from "@agentclientprotocol/sdk";
import { editorWriter } from "../files";
import { labels } from "../labels";

const capabilities = { readTextFile: true, writeTextFile: true };
const request = {
  filePath: "/workspace/file.txt",
  previousContent: "old\n",
  content: "new\r\n",
  encoding: "utf8" as const,
  beforeWrite: () => {},
};

test("ACP checks the editor snapshot before writing and preserves requested line endings", async () => {
  const calls: string[] = [];
  const client = new ClientApp()
    .onRequest(methods.client.fs.readTextFile, ({ params }) => {
      assert.equal(params.sessionId, "s");
      assert.equal(params.path, request.filePath);
      calls.push("read");
      return { content: "old\r\n" };
    })
    .onRequest(methods.client.fs.writeTextFile, ({ params }) => {
      assert.equal(params.sessionId, "s");
      assert.equal(params.path, request.filePath);
      assert.equal(params.content, request.content);
      calls.push("write");
      return {};
    });
  await new AgentApp().connectWith(client, async (context) => {
    const write = editorWriter(context, "s", capabilities)!;
    await write({ ...request, beforeWrite: () => calls.push("before") });
    await write({ ...request, previousContent: "\uFEFFold\n", content: "\uFEFF" + request.content });
  });
  assert.deepEqual(calls, ["read", "before", "write", "read", "write"]);
});

test("ACP requires read access for existing files and can create files with write access alone", async () => {
  let writes = 0;
  const client = new ClientApp().onRequest(methods.client.fs.writeTextFile, () => {
    writes++;
    return {};
  });
  await new AgentApp().connectWith(client, async (context) => {
    assert.equal(editorWriter(context, "s", undefined), undefined);
    assert.equal(editorWriter(context, "s", {}), undefined);
    const write = editorWriter(context, "s", { writeTextFile: true })!;
    assert.equal(await write(request), "local");
    await write({ ...request, previousContent: null });
  });
  assert.equal(writes, 1);
});

test("a read-only client still protects unsaved changes before a local write", async () => {
  const client = new ClientApp().onRequest(methods.client.fs.readTextFile, () => ({ content: "old\n" }));
  await new AgentApp().connectWith(client, async (context) => {
    const write = editorWriter(context, "s", { readTextFile: true })!;
    assert.equal(await write(request), "local");
    await assert.rejects(write({ ...request, previousContent: "other" }), { message: labels.saveFirst });
  });
});

test("ACP rejects conflicting snapshots and propagates editor refusals without local fallback", async () => {
  let writes = 0;
  const client = new ClientApp()
    .onRequest(methods.client.fs.readTextFile, () => ({ content: "unsaved" }))
    .onRequest(methods.client.fs.writeTextFile, () => {
      writes++;
      throw RequestError.invalidParams();
    });
  await new AgentApp().connectWith(client, async (context) => {
    const write = editorWriter(context, "s", capabilities)!;
    await assert.rejects(write(request), { message: labels.saveFirst });
    assert.equal(writes, 0);
    await assert.rejects(write({ ...request, previousContent: null }), { code: -32602 });
    assert.equal(writes, 1);
  });
});

test("ACP can cancel a read while the editor is still waiting", { timeout: 3000 }, async () => {
  const controller = new AbortController();
  let finish!: () => void;
  const client = new ClientApp().onRequest(methods.client.fs.readTextFile, async () => {
    await new Promise<void>((resolve) => {
      finish = resolve;
      controller.abort();
    });
    return { content: "old\n" };
  });
  await new AgentApp().connectWith(client, async (context) => {
    const write = editorWriter(context, "s", capabilities)!;
    await assert.rejects(write({ ...request, signal: controller.signal }), { name: "AbortError" });
    finish();
  });
});
