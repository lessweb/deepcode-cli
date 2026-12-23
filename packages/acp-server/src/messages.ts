import {
  RequestError,
  type ContentBlock,
  type PlanEntry,
  type SessionUpdate,
  type ToolCallContent,
  type ToolKind,
} from "@agentclientprotocol/sdk";
import {
  getDiffFilePath,
  getDiffDetails,
  parseToolCallForPermissions,
  type EditorFileWriter,
  type DiffDetails,
  type SessionMessage,
  type UserPromptContent,
} from "@vegamo/deepcode-core";

export function promptContent(blocks: ContentBlock[]): UserPromptContent {
  const parts: string[] = [],
    imageUrls: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        parts.push(block.text);
        break;
      case "image":
        if (!/^image\/(png|webp|gif|jpe?g)$/i.test(block.mimeType) || !block.data) throw RequestError.invalidParams();
        imageUrls.push(`data:${block.mimeType};base64,${block.data}`);
        break;
      case "resource_link":
        parts.push(block.uri);
        break;
      case "resource": {
        const resource = block.resource;
        if ("text" in resource) parts.push(resource.uri + "\n" + resource.text);
        else if (resource.mimeType?.startsWith("image/"))
          imageUrls.push(`data:${resource.mimeType};base64,${resource.blob}`);
        else throw RequestError.invalidParams(undefined, "Unsupported embedded resource");
        break;
      }
      default:
        throw RequestError.invalidParams(undefined, "Unsupported prompt content");
    }
  }
  const text = parts.join("\n");
  if (!text.trim() && !imageUrls.length) throw RequestError.invalidParams(undefined, "Empty prompt");
  return { text, imageUrls };
}

function parseObject(data: string): Record<string, unknown> {
  try {
    const value = JSON.parse(data);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    /* Older sessions can have plain text tool results. */
  }
  return {};
}
const kinds: Record<string, ToolKind> = {
  read: "read",
  read_image: "read",
  write: "edit",
  edit: "edit",
  bash: "execute",
  WebSearch: "search",
  UpdatePlan: "think",
};
export function diffContent(path: string, details: DiffDetails): ToolCallContent {
  return {
    type: "diff",
    path,
    oldText: details.lines
      .filter((line) => line.kind !== "added")
      .map((line) => line.content)
      .join("\n"),
    newText: details.lines
      .filter((line) => line.kind !== "removed")
      .map((line) => line.content)
      .join("\n"),
  };
}
export function planEntries(plan: string): PlanEntry[] {
  return plan
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => ({
      content: line.replace(/^[-*]\s+(?:\[.\]\s*)?/, ""),
      priority: "medium",
      status: /\[x\]/i.test(line) ? "completed" : /\[[>~-]\]|in_progress/i.test(line) ? "in_progress" : "pending",
    }));
}
export function textUpdate(text: string, thought = false): SessionUpdate {
  return { sessionUpdate: thought ? "agent_thought_chunk" : "agent_message_chunk", content: { type: "text", text } };
}

export class Messages {
  private streamed = { content: "", reasoning: "" };
  private active = new Set<string>();
  // Core executes each tool serially. Keep complete text only until its result arrives.
  private mutation?: Extract<ToolCallContent, { type: "diff" }>;
  recordDiff({ filePath, previousContent, content }: Parameters<EditorFileWriter>[0]) {
    this.mutation = { type: "diff", path: filePath, oldText: previousContent, newText: content.replace(/\r\n/g, "\n") };
  }
  constructor(readonly send: (update: SessionUpdate) => void) {}
  delta(part: "content" | "reasoning", text: string) {
    this.streamed[part] += text;
    this.send(textUpdate(text, part === "reasoning"));
  }
  reset() {
    this.streamed = { content: "", reasoning: "" };
  }
  finish() {
    for (const toolCallId of this.active)
      this.send({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
    this.mutation = undefined;
    this.active.clear();
    this.reset();
  }
  message(message: SessionMessage, replay = false) {
    const params = message.messageParams as {
      tool_calls?: unknown[];
      reasoning_content?: string;
      tool_call_id?: string;
    } | null;
    if (message.role === "user" && replay && message.visible && !message.meta?.isToolFollowUp) {
      if (message.content)
        this.send({ sessionUpdate: "user_message_chunk", content: { type: "text", text: message.content } });
      for (const uri of message.meta?.userPrompt?.imageUrls ?? []) {
        const inline = /^data:([^;]+);base64,(.+)$/.exec(uri);
        this.send({
          sessionUpdate: "user_message_chunk",
          content: inline
            ? { type: "image", mimeType: inline[1], data: inline[2] }
            : { type: "resource_link", uri, name: uri.split("/").pop() || uri },
        });
      }
    }
    if (message.role === "assistant") {
      for (const part of ["reasoning", "content"] as const) {
        const text = part === "content" ? message.content : params?.reasoning_content;
        if (!text || !message.visible) continue;
        const rest = text.startsWith(this.streamed[part]) ? text.slice(this.streamed[part].length) : text;
        if (rest) this.send(textUpdate(rest, part === "reasoning"));
      }
      this.reset();
      for (const raw of params?.tool_calls ?? []) {
        const call = parseToolCallForPermissions(raw);
        if (!call) continue;
        const name = call.function.name,
          rawInput = parseObject(call.function.arguments);
        const file = rawInput.file_path;

        this.active.add(call.id);
        this.send({
          sessionUpdate: "tool_call",
          toolCallId: call.id,
          title: typeof rawInput.command === "string" ? rawInput.command : name,
          name,
          kind: kinds[name] ?? "other",
          status: "pending",
          rawInput,
          locations: typeof file === "string" ? [{ path: file }] : [],
        });
      }
    }
    if (message.role === "tool" && params?.tool_call_id) {
      const toolCallId = params.tool_call_id;
      const result = parseObject(message.content ?? "");
      const meta = result.metadata as Record<string, unknown> | undefined;
      const file = getDiffFilePath(meta ?? null),
        diff = getDiffDetails(meta ?? null);
      const content: ToolCallContent[] = [];
      const text = result.error ?? result.output ?? message.content;
      if (typeof text === "string" && text) content.push({ type: "content", content: { type: "text", text } });
      if (this.mutation && result.ok === true && file === this.mutation.path) content.push(this.mutation);
      else if (diff && file) content.push(diffContent(file, diff));
      this.mutation = undefined;
      this.active.delete(toolCallId);
      this.send({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: result.ok === false ? "failed" : "completed",
        content,
        rawOutput: result,
        locations: file ? [{ path: file }] : undefined,
      });
      if (result.name === "UpdatePlan" && typeof meta?.plan === "string")
        this.send({ sessionUpdate: "plan", entries: planEntries(meta.plan) });
    }
  }
}
