import {
  methods,
  type AgentContext,
  type FileSystemCapabilities,
  type ReadTextFileResponse,
} from "@agentclientprotocol/sdk";
import type { EditorFileWriter } from "@vegamo/deepcode-core";
import { abortable } from "./abort";
import { labels } from "./labels";

export function editorWriter(
  client: AgentContext,
  sessionId: string,
  fs: FileSystemCapabilities | undefined
): EditorFileWriter | undefined {
  if (!fs?.writeTextFile && !fs?.readTextFile) return undefined;
  return async ({ filePath, previousContent, content, beforeWrite, signal }) => {
    signal?.throwIfAborted();
    const file = { sessionId, path: filePath };
    const options = signal ? { cancellationSignal: signal } : undefined;
    if (previousContent !== null) {
      if (!fs.readTextFile) return "local";
      const editor = await abortable<ReadTextFileResponse>(
        client.request(methods.client.fs.readTextFile, file, options),
        signal
      );
      const text = editor.content.replace(/\r\n/g, "\n");
      // Some clients keep the BOM out of the editable text.
      if (previousContent.startsWith("\uFEFF") && text === previousContent.slice(1)) {
        content = content.replace(/^\uFEFF/, "");
      } else if (text !== previousContent) {
        throw new Error(labels.saveFirst);
      }
    }
    signal?.throwIfAborted();
    if (!fs.writeTextFile) return "local";
    beforeWrite();
    await abortable(client.request(methods.client.fs.writeTextFile, { ...file, content }, options), signal);
  };
}
