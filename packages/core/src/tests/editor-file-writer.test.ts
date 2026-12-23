import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import type { EditorFileWriter, ToolExecutionContext } from "../common/tool-types";
import { writeTextFile } from "../common/file-utils";
import { handleEditTool } from "../tools/edit-handler";
import { handleReadTool } from "../tools/read-handler";
import { handleWriteTool } from "../tools/write-handler";
import { ToolExecutor } from "../tools/executor";

function setup(t: TestContext, writeFile: EditorFileWriter) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deepcode-editor-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filePath = path.join(root, "file.txt");
  const checkpoints: string[] = [];
  const context: ToolExecutionContext = {
    projectRoot: root,
    sessionId: root,
    toolCall: { id: "write", type: "function", function: { name: "Write", arguments: "{}" } },
    writeFile,
    onBeforeFileMutation: () => checkpoints.push("before"),
    onAfterFileMutation: () => checkpoints.push("after"),
  };
  return { filePath, context, checkpoints };
}

test("the public writeTextFile helper writes synchronously and returns the byte count", (t) => {
  const { filePath } = setup(t, async () => "local");
  const count = writeTextFile(filePath, "one\ntwo", "utf8", "CRLF");
  assert.equal(count, 8);
  assert.equal(fs.readFileSync(filePath, "utf8"), "one\r\ntwo");
});

test("editor writes preserve encoding and line endings and refresh snippets for further edits", async (t) => {
  const previous: (string | null)[] = [];
  const { filePath, context, checkpoints } = setup(t, async (request) => {
    previous.push(request.previousContent);
    request.beforeWrite();
    fs.writeFileSync(request.filePath, request.content, request.encoding);
  });
  fs.writeFileSync(filePath, "\uFEFFfirst\r\n", "utf16le");
  await handleReadTool({ file_path: filePath }, context);
  const write = await handleWriteTool({ file_path: filePath, content: "second\n" }, context);
  assert.equal(write.ok, true, write.error);
  const snippet = write.metadata?.snippet as { id: string };
  const edit = await handleEditTool({ snippet_id: snippet.id, old_string: "second", new_string: "third" }, context);
  assert.equal(edit.ok, true, edit.error);
  assert.deepEqual(previous, ["\uFEFFfirst\n", "\uFEFFsecond\n"]);
  assert.deepEqual(checkpoints, ["before", "after", "before", "after"]);
  assert.deepEqual(fs.readFileSync(filePath), Buffer.from("\uFEFFthird\r\n", "utf16le"));
});

test("tool executor forwards editor hooks for creating a file in a new directory", async (t) => {
  const { context, checkpoints } = setup(t, async (request) => {
    assert.equal(request.previousContent, null);
    request.beforeWrite();
    fs.writeFileSync(request.filePath, request.content);
  });
  const filePath = path.join(context.projectRoot, "nested", "new.txt");
  context.toolCall.function.arguments = JSON.stringify({ file_path: filePath, content: "created" });
  const executor = new ToolExecutor(context.projectRoot);
  const [execution] = await executor.executeToolCalls(context.sessionId, [context.toolCall], context);
  assert.equal(execution.result.ok, true, execution.result.error);
  assert.deepEqual(checkpoints, ["before", "after"]);
  assert.equal(fs.readFileSync(filePath, "utf8"), "created");
});

for (const cause of ["refusal", "race", "unsaved", "local"] as const) {
  test(`editor write handles ${cause} without a second write`, async (t) => {
    const { context, filePath, checkpoints } = setup(t, async (request) => {
      if (cause === "local") return "local";
      if (cause === "refusal") throw new Error("refused");
      if (cause === "race") fs.writeFileSync(request.filePath, "concurrent");
      request.beforeWrite();
    });
    fs.writeFileSync(filePath, "original");
    await handleReadTool({ file_path: filePath }, context);
    const result = await handleWriteTool({ file_path: filePath, content: "new" }, context);
    assert.equal(result.ok, cause === "local", result.error);
    assert.deepEqual(checkpoints, cause === "local" ? ["before", "after"] : cause === "unsaved" ? ["before"] : []);
    assert.equal(
      fs.readFileSync(filePath, "utf8"),
      cause === "race" ? "concurrent" : cause === "local" ? "new" : "original"
    );
  });
}
