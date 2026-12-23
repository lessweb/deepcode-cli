import {
  RequestError,
  type McpServer,
  type SessionConfigOption,
  type SessionModeState,
} from "@agentclientprotocol/sdk";
import {
  DEEPSEEK_V4_MODELS,
  resolveCurrentSettings,
  resolveEffectivePlusSettings,
  resolveOpenAIConnection,
  type McpServerConfig,
  type ModelConfigSelection,
} from "@vegamo/deepcode-core";
import { labels } from "./labels";

export function requireAuth(cwd: string, file?: string) {
  const settings = resolveCurrentSettings(cwd, file);
  const plus = resolveEffectivePlusSettings(settings);
  if (!resolveOpenAIConnection(settings, plus.apiKey, plus.subscriptionPlan).apiKey) throw RequestError.authRequired();
}

export function mcpConfig(servers: McpServer[]) {
  const result: Record<string, McpServerConfig> = Object.create(null);
  for (const server of servers) {
    if (!server.name.trim() || ["__proto__", "constructor", "prototype"].includes(server.name))
      throw RequestError.invalidParams();
    if ("command" in server)
      result[server.name] = {
        command: server.command,
        args: server.args,
        env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
      };
    else if (server.type === "acp") throw RequestError.invalidParams(undefined, "Unsupported MCP transport");
    else {
      if (!URL.canParse(server.url) || !["http:", "https:"].includes(new URL(server.url).protocol))
        throw RequestError.invalidParams();
      result[server.name] = {
        type: server.type,
        url: server.url,
        headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
      };
    }
  }
  return result;
}

export class Configuration {
  mode = "default";
  private overrides: Partial<ModelConfigSelection> = {};
  private readonly models: Set<string>;
  private readonly servers: Record<string, McpServerConfig>;
  constructor(
    readonly cwd: string,
    readonly file: string | undefined,
    servers: McpServer[]
  ) {
    this.servers = mcpConfig(servers);
    this.models = new Set([...DEEPSEEK_V4_MODELS, this.settings().model]);
  }
  settings() {
    const base = resolveCurrentSettings(this.cwd, this.file);
    return { ...base, ...this.overrides, mcpServers: { ...base.mcpServers, ...this.servers } };
  }
  modes(): SessionModeState {
    return {
      currentModeId: this.mode,
      availableModes: [
        { id: "default", name: labels.defaultMode },
        { id: "plan", name: labels.planMode },
      ],
    };
  }
  options(): SessionConfigOption[] {
    const settings = this.settings();
    return [
      {
        id: "mode",
        category: "mode",
        name: labels.mode,
        type: "select",
        currentValue: this.mode,
        options: this.modes().availableModes.map(({ id, name }) => ({ value: id, name })),
      },
      {
        id: "model",
        category: "model",
        name: labels.model,
        type: "select",
        currentValue: settings.model,
        options: [...this.models].map((value) => ({ value, name: value })),
      },
      {
        id: "thinking",
        category: "model_config",
        name: labels.thinking,
        type: "select",
        currentValue: settings.thinkingEnabled ? "on" : "off",
        options: [
          { value: "on", name: labels.on },
          { value: "off", name: labels.off },
        ],
      },
      {
        id: "effort",
        category: "thought_level",
        name: labels.effort,
        type: "select",
        currentValue: settings.reasoningEffort,
        options: ["low", "high", "max"].map((value) => ({ value, name: value })),
      },
    ];
  }
  set(id: string, value: unknown) {
    if (id === "mode" && (value === "plan" || value === "default")) this.mode = value;
    else if (id === "model" && typeof value === "string" && this.models.has(value)) this.overrides.model = value;
    else if (id === "thinking" && (value === "on" || value === "off")) this.overrides.thinkingEnabled = value === "on";
    else if (id === "effort" && (value === "low" || value === "high" || value === "max"))
      this.overrides.reasoningEffort = value;
    else throw RequestError.invalidParams(undefined, "Invalid configuration option");
  }
}
