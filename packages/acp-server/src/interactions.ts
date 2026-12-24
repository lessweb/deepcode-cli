import {
  methods,
  type AgentContext,
  type PermissionOption,
  type RequestPermissionRequest,
  type ElicitationPropertySchema,
} from "@agentclientprotocol/sdk";
import {
  parseToolCallForPermissions,
  parseUserQuestions,
  type AskPermissionRequest,
  type UserPromptContent,
  type PermissionScope,
} from "@vegamo/deepcode-core";
import { PLAN_IMPLEMENTATION_CHOICES } from "@vegamo/deepcode-core/common/plan-implementation";
import { labels } from "./labels";
import { diffContent } from "./messages";

import { abortable } from "./abort";
export class Interactions {
  constructor(
    readonly client: AgentContext,
    readonly sessionId: string,
    readonly forms: boolean,
    readonly signal: AbortSignal
  ) {}
  private async select(toolCall: RequestPermissionRequest["toolCall"], options: PermissionOption[]) {
    this.signal.throwIfAborted();
    const { outcome } = await abortable(
      this.client.request(
        methods.client.session.requestPermission,
        { sessionId: this.sessionId, toolCall, options },
        { cancellationSignal: this.signal }
      ),
      this.signal
    );
    if (outcome.outcome !== "selected" || !options.some((item) => item.optionId === outcome.optionId)) return null;
    return outcome.optionId;
  }
  async permissions(requests: AskPermissionRequest[], agentName?: string): Promise<UserPromptContent | null> {
    const permissions: NonNullable<UserPromptContent["permissions"]> = [];
    const alwaysAllows = new Set<PermissionScope>();
    for (const { toolCallId, name, command, description, scopes, diff } of requests) {
      const options: PermissionOption[] = [{ optionId: "once", kind: "allow_once", name: labels.allowOnce }];
      if (scopes.length && !scopes.includes("unknown"))
        options.push({
          optionId: "always",
          kind: "allow_always",
          name: labels.allowAlways + " (" + scopes.join(", ") + ")",
        });
      options.push({ optionId: "deny", kind: "reject_once", name: labels.reject });
      const title = command || description || name;
      const choice = await this.select(
        {
          toolCallId,
          title: agentName ? `${agentName} — ${title}` : title,
          name,
          content: diff ? [diffContent(diff.filePath, diff.details)] : undefined,
          rawInput: { command, description, scopes },
        },
        options
      );
      if (!choice) return null;
      if (choice === "always") for (const scope of scopes) if (scope !== "unknown") alwaysAllows.add(scope);
      permissions.push({ toolCallId, permission: choice === "deny" ? "deny" : "allow" });
    }
    return permissions.length ? { permissions, alwaysAllows: [...alwaysAllows] } : null;
  }
  async plan() {
    return this.select(
      { toolCallId: crypto.randomUUID(), title: labels.planChoice, kind: "switch_mode" },
      PLAN_IMPLEMENTATION_CHOICES.filter((item) => item.value !== "clear-context").map(({ value, label }) => ({
        optionId: value,
        kind: value === "implement" ? "allow_once" : "reject_once",
        name: label,
      }))
    );
  }
  async questions(calls: unknown[], agentName?: string): Promise<UserPromptContent | string> {
    const questions = calls.flatMap((raw) => {
      const call = parseToolCallForPermissions(raw);
      if (!call) return [];
      const parsed = parseUserQuestions(JSON.parse(call.function.arguments).questions);
      return parsed.ok ? parsed.value.map((q) => ({ ...q, toolCallId: call.id })) : [];
    });
    const title = (text: string) => (agentName ? `${agentName} — ${text}` : text);
    const summary = questions
      .map((q) =>
        [
          title(q.question),
          ...q.options.map((opt) => "- " + opt.label + (opt.description ? " — " + opt.description : "")),
        ].join("\n")
      )
      .join("\n\n");
    const answers: string[] = [];
    for (const q of questions) {
      let answer: string | undefined;
      const values = q.options.map((opt) => opt.label);
      if (this.forms) {
        const option: ElicitationPropertySchema = q.multiSelect
          ? { type: "array", items: { type: "string", enum: values } }
          : { type: "string", enum: values };
        try {
          this.signal.throwIfAborted();
          const response = await abortable(
            this.client.request(
              methods.client.elicitation.create,
              {
                sessionId: this.sessionId,
                toolCallId: q.toolCallId,
                mode: "form",
                message: title(q.question),
                requestedSchema: {
                  type: "object",
                  properties: {
                    answer: {
                      ...option,
                      title: q.question,
                      description: q.options.map((o) => [o.label, o.description].filter(Boolean).join(": ")).join("\n"),
                    },
                    other: { type: "string", title: labels.other },
                  },
                },
              },
              { cancellationSignal: this.signal }
            ),
            this.signal
          );
          if (response.action !== "accept") return summary;
          const content = response.content as Record<string, unknown> | undefined;
          answer = [content?.answer, content?.other]
            .flat()
            .filter((x) => typeof x === "string" && x.trim())
            .join(", ");
          if (!answer) return summary;
        } catch {
          this.signal.throwIfAborted();
        }
      }
      if (!answer) {
        if (q.multiSelect) return summary;
        const options: PermissionOption[] = q.options.map((o, i) => ({
          optionId: String(i),
          kind: "allow_once",
          name: [o.label, o.description].filter(Boolean).join(" — "),
        }));
        options.push({ optionId: "other", kind: "reject_once", name: labels.other });
        const selected = await this.select({ title: title(q.question), toolCallId: q.toolCallId }, options);
        if (!selected || selected === "other") return summary;
        answer = values[Number(selected)];
      }
      answers.push(q.question + "\n" + answer);
    }
    return answers.length ? { text: answers.join("\n\n"), isAnswers: true } : summary;
  }
}
