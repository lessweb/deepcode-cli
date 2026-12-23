import assert from "node:assert/strict";
import { test } from "node:test";
import type * as vscode from "vscode";
import { createEditorFileWriter } from "../editor-file-writer.js";

function fixture() {
  const events: string[] = [];
  let replacement: string;
  const document = {
    text: "original\r\n",
    eol: 2,
    isDirty: false,
    positionAt: (offset: number) => offset,
    getText: () => document.text,
    save: async () => {
      events.push("save");
      return true;
    },
  };
  const workspace = {
    textDocuments: [],
    openTextDocument: async () => document,
    applyEdit: async () => {
      events.push("apply");
      document.text = replacement;
      return true;
    },
  };
  const write = createEditorFileWriter({
    Uri: { file: (file: string) => file },
    Range: class {},
    TextEdit: { replace: (_range: unknown, text: string) => text },
    EndOfLine: { CRLF: 2, LF: 1 },
    WorkspaceEdit: class {
      set(_uri: string, [text]: string[]) {
        replacement = text;
      }
      createFile(_uri: string, options: { contents: Buffer }) {
        replacement = options.contents.toString();
      }
    },
    workspace,
  } as unknown as typeof vscode);
  const request = {
    filePath: "/file.txt",
    encoding: "utf8" as const,
    content: "\uFEFFedited\r\n",
    previousContent: "\uFEFForiginal\n",
    beforeWrite: () => events.push("before"),
  };
  return { document, workspace, write, request, events };
}

test("editor replaces and saves the document without duplicating its BOM", async () => {
  const { write, request, document, events } = fixture();
  await write(request);
  assert.equal(document.text, "edited\r\n");
  assert.deepEqual(events, ["before", "apply", "save"]);
});

test("editor creates a file with its initial contents in a single workspace edit", async () => {
  const { write, request, document, events } = fixture();
  await write({ ...request, previousContent: null });
  assert.equal(document.text, request.content);
  assert.deepEqual(events, ["before", "apply"]);
});

test("dirty and stale documents block writes before applying any change", async () => {
  const { write, request, document, events } = fixture();
  document.isDirty = true;
  await assert.rejects(write(request), /Save or revert/);
  document.isDirty = false;
  document.text = "changed";
  await assert.rejects(write(request), /Save or revert/);
  assert.deepEqual(events, []);
});

test("editor reports failed edits, concurrent changes and save failures", async () => {
  const { write, request, workspace, document, events } = fixture();
  const apply = workspace.applyEdit;
  workspace.applyEdit = async () => false;
  await assert.rejects(write(request), /could not apply/);
  workspace.applyEdit = async () => true;
  await assert.rejects(write(request), /Save or revert/);
  assert.deepEqual(events, ["before", "before"]);
  workspace.applyEdit = apply;
  document.save = async () => false;
  await assert.rejects(write(request), /could not save/);
});
