import {
  methods,
  RequestError,
  type AgentContext,
  type ClientCapabilities,
  type ContentBlock,
  type PromptResponse,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import {
  SessionManager,
  clearSessionState,
  clearSessionWorkingDir,
  createOpenAIClient,
  withPlusSubscription,
  getCurrentToolCallBatch,
  type SessionEntry,
  type UserPromptContent,
} from "@vegamo/deepcode-core";
import { buildSlashCommands, findExactSlashCommand } from "@vegamo/deepcode-core/common/slash-commands";
import { getCompletedProposedPlan, getImplementationPrompt } from "@vegamo/deepcode-core/common/plan-implementation";
import { type Configuration, requireAuth } from "./config";
import { Messages, promptContent, textUpdate } from "./messages";
import { Interactions } from "./interactions";
import { editorWriter } from "./files";
import { labels } from "./labels";

export class Session {
  readonly manager: SessionManager;
  private controller?: AbortController;
  private closed = false;
  private turn?: Promise<PromptResponse>;
  private questionSessionId?: string;
  private writes = Promise.resolve();
  private readonly messages = new Messages((update) => this.send(update));
  private title?: string | null;
  private tokens?: number;
  private ready = false;
  constructor(
    readonly id: string,
    readonly config: Configuration,
    readonly client: AgentContext,
    readonly caps: ClientCapabilities
  ) {
    const settings = () => config.settings();
    const writer = editorWriter(client, id, caps.fs);
    this.manager = new SessionManager({
      projectRoot: config.cwd,
      getResolvedSettings: settings,
      createOpenAIClient: withPlusSubscription(settings, (context) => {
        const { model, thinkingEnabled, reasoningEffort } = settings();
        return { ...createOpenAIClient(config.cwd, context, config.file), model, thinkingEnabled, reasoningEffort };
      }),
      renderMarkdown: (text) => text,
      writeFile: async (request, sessionId) => {
        if (sessionId === this.id) this.messages.recordDiff(request);
        return writer ? writer(request) : "local";
      },
      onLlmRetry: ({ sessionId }) => {
        if (sessionId === this.id) this.messages.reset();
      },
      onToolStart: (toolCallId, sessionId) => {
        if (sessionId === this.id) this.send({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
      },
      onAssistantDelta: (part, text, sessionId) => {
        if (sessionId === this.id) this.messages.delta(part, text);
      },
      onAssistantMessage: (msg, connected) => {
        if (msg.sessionId !== this.id) return;
        if (connected) this.messages.message(msg);
        else if (msg.role === "assistant" && msg.visible && msg.content) this.send(textUpdate(msg.content));
      },
      onSessionEntryUpdated: (entry) => this.info(entry),
    });
  }
  get busy() {
    return this.closed || !this.ready || !!this.turn;
  }
  private send(update: SessionUpdate) {
    if (this.closed) return;
    this.writes = this.writes
      .then(() => this.client.notify(methods.client.session.update, { sessionId: this.id, update }))
      .catch(() => this.cancel());
  }
  private info(entry: SessionEntry) {
    if (entry.id !== this.id) return;
    if (entry.summary && entry.summary !== this.title) {
      this.title = entry.summary;
      this.send({ sessionUpdate: "session_info_update", title: entry.summary, updatedAt: entry.updateTime });
    }
    if (entry.activeTokens && this.tokens !== entry.activeTokens) {
      this.tokens = entry.activeTokens;
      this.send({ sessionUpdate: "usage_update", used: this.tokens, size: this.config.settings().contextWindow });
    }
  }
  private async commands() {
    return buildSlashCommands(await this.manager.listSkills(this.id)).filter((item) =>
      ["skill", "skills", "init", "continue", "compact", "plan", "mcp"].includes(item.kind)
    );
  }
  async open(replay: boolean) {
    const entry = this.manager.getSession(this.id);
    if (entry?.planMode) this.config.mode = "plan";
    this.manager.setActiveSessionId(this.id);
    await this.manager.initMcpServers(this.config.settings().mcpServers);
    if (this.closed) throw RequestError.requestCancelled();
    if (replay) {
      for (const msg of this.manager.listSessionMessages(this.id)) this.messages.message(msg, true);
      if (entry) this.info(entry);
      await this.writes;
    }
    const availableCommands = (await this.commands()).map(({ name, description }) => ({ name, description }));
    this.ready = true;
    setImmediate(() => this.send({ sessionUpdate: "available_commands_update", availableCommands }));
    return { modes: this.config.modes(), configOptions: this.config.options() };
  }
  configure(id: string, value: unknown) {
    this.config.set(id, value);
    if (id === "mode") this.send({ sessionUpdate: "current_mode_update", currentModeId: this.config.mode });
    const configOptions = this.config.options();
    this.send({ sessionUpdate: "config_option_update", configOptions });
    return { configOptions };
  }
  cancel(rootId = this.id) {
    if (this.controller?.signal.aborted) return;
    // A prompt sent to a resumed child can now be awaiting its parent's automatic reply.
    const root = this.manager.getRootSessionId(this.id);
    if (rootId !== this.id || (root !== this.id && this.manager.isSessionRunning(root))) {
      if (!this.controller) return;
      this.manager.interruptSession(root);
      this.questionSessionId = undefined;
      this.controller.abort();
      return;
    }
    this.controller?.abort();
    // An approval can pause every runtime, and a legacy question can outlive the prompt.
    const tree = this.manager.listAgentTree(this.id);
    const waiting = tree.some((entry) => entry.id === this.id && entry.status === "waiting_for_agent");
    const running = tree.some((entry) => entry.status !== "interrupted" && this.manager.isSessionRunning(entry.id));
    if (!waiting && !running) return;
    this.questionSessionId = undefined;
    this.manager.interruptSession(this.id);
  }
  async close() {
    this.closed = true;
    if (this.controller) this.cancel();
    await this.turn?.catch(() => {});
    this.manager.dispose();
    clearSessionState(this.id);
    clearSessionWorkingDir(this.id);
    await this.writes;
  }
  private async command(prompt: UserPromptContent, signal: AbortSignal): Promise<boolean> {
    const text = prompt.text?.trim() ?? "";
    if (!text.startsWith("/")) return false;
    const commands = await this.commands();
    const token = text.split(/\s+/)[0];
    const command = findExactSlashCommand(commands, token);
    if (!command) return false;
    const args = text.slice(token.length).trim();
    switch (command.kind) {
      case "skill":
        prompt.skills = command.skill ? [command.skill] : [];
        return false;
      case "plan":
        this.configure("mode", "plan");
        prompt.text = args;
        return !args && !prompt.imageUrls?.length;
      case "skills":
        this.send(
          textUpdate(
            commands
              .filter((c) => c.skill)
              .map((c) => c.label + " — " + c.description)
              .join("\n") || labels.noSkills
          )
        );
        return true;
      case "mcp":
        this.send(
          textUpdate(
            this.manager
              .getMcpStatus()
              .map((s) => [s.name, s.status, ...s.tools].join(" "))
              .join("\n") || labels.noMcp
          )
        );
        return true;
      case "compact": {
        const result = this.manager.getSession(this.id)
          ? (await this.manager.compactSession(this.id, signal))
            ? labels.compactDone
            : labels.compactFailed
          : labels.noSession;
        this.send(textUpdate(result));
        return true;
      }
      case "continue":
        if (!this.manager.getSession(this.id)) {
          this.send(textUpdate(labels.noSession));
          return true;
        }
    }
    return false;
  }
  async prompt(blocks: ContentBlock[], signal: AbortSignal): Promise<PromptResponse> {
    if (this.busy || this.closed) throw RequestError.invalidRequest(undefined, "Session busy or closed");
    try {
      this.turn = this.execute(blocks, signal);
      return await this.turn;
    } finally {
      this.turn = undefined;
    }
  }
  private async execute(blocks: ContentBlock[], signal: AbortSignal): Promise<PromptResponse> {
    const controller = new AbortController();
    this.controller = controller;
    const cancel = () => this.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    try {
      controller.signal.throwIfAborted();
      const prompt = promptContent(blocks);
      requireAuth(this.config.cwd, this.config.file);
      if (await this.command(prompt, controller.signal))
        return { stopReason: controller.signal.aborted ? "cancelled" : "end_turn" };
      return await this.run(prompt, controller);
    } catch (error) {
      if (controller.signal.aborted) return { stopReason: "cancelled" };
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
      this.messages.finish();
      if (controller.signal.aborted)
        for (const item of this.manager.listQueuedMessages(this.id)) this.manager.removeQueuedMessage(this.id, item.id);
      await this.writes;
      this.controller = undefined;
    }
  }
  private async run(prompt: UserPromptContent, controller: AbortController): Promise<PromptResponse> {
    const { signal } = controller;
    const interactions = new Interactions(this.client, this.id, !!this.caps.elicitation?.form, signal);
    const current = () => this.manager.getSession(this.id);
    const previous = current();
    // A legacy client answers an unresolved question with a normal session prompt.
    const question = this.questionSessionId ? this.manager.getSession(this.questionSessionId) : undefined;
    let target = question?.status === "waiting_for_user" ? question : previous;
    if (target?.status === "waiting_for_user") prompt.isAnswers = true;
    if (target?.status === "ask_permission" || target?.status === "permission_denied") {
      const grants = await interactions.permissions(target.askPermissions ?? []);
      if (!grants) return { stopReason: "cancelled" };
      if (prompt.text === "/continue") prompt.text = "";
      Object.assign(prompt, grants);
    }
    for (;;) {
      signal.throwIfAborted();
      prompt.planMode = target?.subagent ? target.planMode : this.config.mode === "plan";
      if (target) {
        try {
          await this.manager.replySession(target.id, prompt, controller);
        } finally {
          if (target.id !== this.id) this.manager.setActiveSessionId(this.id);
        }
      } else await this.manager.createSession(prompt, controller, this.id);
      this.questionSessionId = undefined;
      await this.manager.waitForAgentTreeIdle(this.id);
      await this.writes;
      signal.throwIfAborted();
      const entry = current();
      if (!entry) throw RequestError.internalError();
      if (entry.status === "interrupted") return { stopReason: "cancelled" };
      target =
        this.manager
          .listAgentTree(this.id)
          .find((item) => item.status === "ask_permission" || item.status === "waiting_for_user") ?? entry;
      if (target.status === "ask_permission") {
        const grants = await interactions.permissions(target.askPermissions ?? [], target.subagent?.name);
        if (!grants) {
          this.cancel();
          return { stopReason: "cancelled" };
        }
        prompt = grants;
        continue;
      }
      if (target.status === "waiting_for_user") {
        const batch = getCurrentToolCallBatch(this.manager.listSessionMessages(target.id));
        const answer = await interactions.questions(batch.questions, target.subagent?.name);
        if (typeof answer === "string") {
          this.questionSessionId = target.id;
          if (answer) this.send(textUpdate(answer));
          break;
        }
        prompt = answer;
        continue;
      }
      if (entry.assistantRefusal) {
        this.send(textUpdate(entry.assistantRefusal));
        return { stopReason: "refusal" };
      }
      if (entry.status === "failed") throw RequestError.internalError(undefined, "Model request failed");
      const plan = getCompletedProposedPlan(this.config.mode === "plan", entry.status, entry.assistantReply);
      if (plan) {
        const choice = await interactions.plan();
        if (choice === "implement" || choice === "default") this.configure("mode", "default");
        if (choice === "implement") {
          prompt = { text: getImplementationPrompt(plan) };
          continue;
        }
      }
      break;
    }
    const usage = current()?.usage;
    return {
      stopReason: "end_turn",
      usage: usage
        ? {
            totalTokens: usage.total_tokens - (previous?.usage?.total_tokens ?? 0),
            inputTokens: usage.prompt_tokens - (previous?.usage?.prompt_tokens ?? 0),
            outputTokens: usage.completion_tokens - (previous?.usage?.completion_tokens ?? 0),
          }
        : undefined,
    };
  }
}
