import type { EditorFileWriter } from "@vegamo/deepcode-core";
import type * as vscode from "vscode";

const conflict = "The editor and disk versions differ. Save or revert the file, then read it again.";

export function createEditorFileWriter(api: typeof vscode): EditorFileWriter {
  return async ({ filePath, content, encoding, previousContent, beforeWrite }) => {
    const uri = api.Uri.file(filePath);
    const edit = new api.WorkspaceEdit();
    if (previousContent === null) {
      if (api.workspace.textDocuments.some((doc) => doc.uri.toString() === uri.toString() && doc.isDirty)) {
        throw new Error(conflict);
      }
      edit.createFile(uri, { contents: Buffer.from(content, encoding) });
      beforeWrite();
      if (!(await api.workspace.applyEdit(edit))) throw new Error("The editor could not create the file.");
      return;
    }

    const document = await api.workspace.openTextDocument(uri);
    // VS Code keeps the BOM in the document encoding, outside the editable text.
    const original = document.getText();
    if (document.isDirty || original.replace(/\r\n/g, "\n") !== previousContent.replace(/^\uFEFF/, "")) {
      throw new Error(conflict);
    }
    const target = previousContent.startsWith("\uFEFF") ? content.replace(/^\uFEFF/, "") : content;
    const range = new api.Range(document.positionAt(0), document.positionAt(original.length));
    const edits = [api.TextEdit.replace(range, target)];
    const eol = target.includes("\r\n") ? api.EndOfLine.CRLF : api.EndOfLine.LF;
    if (target.includes("\n") && document.eol !== eol) edits.push(api.TextEdit.setEndOfLine(eol));
    edit.set(uri, edits);
    beforeWrite();
    if (!(await api.workspace.applyEdit(edit))) throw new Error("The editor could not apply the changes.");
    if (document.getText() !== target) throw new Error(conflict);
    if (!(await document.save())) throw new Error("The editor could not save the file.");
  };
}
