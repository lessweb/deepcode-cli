import { createHash } from "crypto";
import {
  McpClient,
  type McpConnection,
  type McpToolDefinition,
  type McpPromptDefinition,
  type McpResourceDefinition,
} from "./mcp-client";
import type { McpServerConfig } from "../settings";
import type { ToolDefinition } from "../prompt";
import { prepareMcpInputSchema, type PreparedMcpInputSchema } from "./mcp-schema";

const MCP_STARTUP_TIMEOUT_MS = process.env.DEEPCODE_MCP_TIMEOUT
  ? parseInt(process.env.DEEPCODE_MCP_TIMEOUT, 10)
  : 30_000;
const MCP_CALL_TOOL_TIMEOUT_MS = 60_000;
const API_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
const API_TOOL_NAME_MAX_LENGTH = 64;

type McpToolEntry = {
  serverName: string;
  originalName: string;
  namespacedName: string;
  definition: McpToolDefinition;
  client: McpConnection;
};

export type McpServerStatus = {
  name: string;
  status: "starting" | "ready" | "failed" | "reconnecting";
  connected: boolean;
  error?: string;
  toolCount: number;
  tools: string[];
  promptCount: number;
  prompts: string[];
  resourceCount: number;
  resources: string[];
};

function buildMcpNamespacedName(
  serverName: string,
  toolName: string,
  usedNames: ReadonlySet<string> = new Set()
): string {
  const rawName = buildRawMcpNamespacedName(serverName, toolName);
  const sanitizedName = `mcp__${sanitizeApiToolNamePart(serverName)}__${sanitizeApiToolNamePart(toolName)}`;
  let candidate = fitApiToolName(sanitizedName, rawName);
  if (!usedNames.has(candidate)) {
    return candidate;
  }

  const hash = hashToolName(rawName);
  candidate = fitApiToolNameWithSuffix(sanitizedName, `_${hash}`);
  if (!usedNames.has(candidate)) {
    return candidate;
  }

  for (let index = 2; ; index += 1) {
    candidate = fitApiToolNameWithSuffix(sanitizedName, `_${hash}_${index}`);
    if (!usedNames.has(candidate)) {
      return candidate;
    }
  }
}

export class McpManager {
  private clients = new Map<string, McpConnection>();
  private tools: McpToolEntry[] = [];
  private toolSchemas = new WeakMap<McpToolDefinition, PreparedMcpInputSchema>();
  private prompts: Array<{
    serverName: string;
    namespacedName: string;
    definition: McpPromptDefinition;
    client: McpConnection;
  }> = [];
  private resources: Array<{
    serverName: string;
    namespacedName: string;
    definition: McpResourceDefinition;
    client: McpConnection;
  }> = [];
  private initialized = false;
  private disposed = false;
  private configuredServerNames: string[] = [];
  private serverStatuses: McpServerStatus[] = [];
  private onToolsListChanged: (() => void) | null = null;
  private onStatusChanged: (() => void) | null = null;
  private serverConfigs: Record<string, McpServerConfig> = {};

  constructor(private readonly projectRoot?: string) {}

  prepare(servers?: Record<string, McpServerConfig>): void {
    if (!servers || Object.keys(servers).length === 0) return;
    this.disposed = false;

    for (const name of Object.keys(servers)) {
      if (!this.configuredServerNames.includes(name)) {
        this.configuredServerNames.push(name);
      }
      if (this.serverStatuses.some((status) => status.name === name)) {
        continue;
      }
      this.setStatus({
        name,
        status: "starting",
        connected: false,
        toolCount: 0,
        tools: [],
        promptCount: 0,
        prompts: [],
        resourceCount: 0,
        resources: [],
      });
    }
  }

  async initialize(servers?: Record<string, McpServerConfig>): Promise<void> {
    if (this.initialized || this.disposed) return;
    this.initialized = true;

    if (!servers || Object.keys(servers).length === 0) return;

    this.serverConfigs = servers;
    this.prepare(servers);

    // Parallel connect with bounded concurrency: batches of CONCURRENCY
    // servers start together, so total startup is ~1/CONCURRENCY of serial
    // while avoiding a memory spike from spawning every process at once.
    // Promise.allSettled keeps one failing server from blocking its batch.
    const entries = Object.entries(servers);
    const CONCURRENCY = 5;
    for (let i = 0; i < entries.length; i += CONCURRENCY) {
      if (this.disposed) break;
      const batch = entries.slice(i, i + CONCURRENCY);
      await Promise.allSettled(batch.map(([name, config]) => this.connectServer(name, config)));
    }
  }

  async reconnect(name: string, config?: McpServerConfig): Promise<void> {
    if (this.disposed) return;
    const effectiveConfig = config ?? this.serverConfigs[name];
    if (!effectiveConfig) return;
    if (config) {
      this.serverConfigs[name] = config;
    }

    this.setStatus({
      name,
      status: "reconnecting",
      connected: false,
      error: "Reconnecting...",
      toolCount: 0,
      tools: [],
      promptCount: 0,
      prompts: [],
      resourceCount: 0,
      resources: [],
    });

    await this.connectServer(name, effectiveConfig);
  }

  private async connectServer(name: string, config: McpServerConfig): Promise<void> {
    if (this.disposed) return;

    // Clean up stale entries from previous connection attempts
    this.clients.get(name)?.disconnect();
    this.clients.delete(name);
    this.tools = this.tools.filter((t) => t.serverName !== name);
    this.prompts = this.prompts.filter((p) => p.serverName !== name);
    this.resources = this.resources.filter((r) => r.serverName !== name);

    let client: McpConnection | undefined;
    try {
      const onNotification = (method: string) => {
        if (method === "notifications/tools/list_changed" && client && this.clients.get(name) === client) {
          this.refreshServerTools(name, client).catch(() => {});
        }
      };
      const onDisconnect = (reason: string) => {
        if (client && this.clients.get(name) === client) this.onServerCrash(name, reason);
      };
      if (config.type === "http" || config.type === "sse") {
        const { createRemoteClient } = await import("./mcp-remote-client.js");
        if (this.disposed || this.clients.has(name) || this.serverConfigs[name] !== config) return;
        client = createRemoteClient(config, onNotification, onDisconnect);
      } else if ("command" in config) {
        client = new McpClient(
          name,
          config.command,
          config.args,
          config.env,
          onNotification,
          onDisconnect,
          this.projectRoot
        );
      } else {
        throw new Error("Invalid MCP server configuration.");
      }
      this.clients.set(name, client);
      await client.connect(MCP_STARTUP_TIMEOUT_MS);
      if (this.clients.get(name) !== client) return;

      const serverTools = await client.listTools(MCP_STARTUP_TIMEOUT_MS);
      if (this.clients.get(name) !== client) return;
      const toolNamespacedNames: string[] = [];
      const usedToolNames = new Set(this.tools.map((tool) => tool.namespacedName));
      for (const tool of serverTools) {
        const namespacedName = buildMcpNamespacedName(name, tool.name, usedToolNames);
        usedToolNames.add(namespacedName);
        this.tools.push({
          serverName: name,
          originalName: tool.name,
          namespacedName,
          definition: tool,
          client,
        });
        toolNamespacedNames.push(namespacedName);
      }

      let serverPrompts: McpPromptDefinition[] = [];
      try {
        serverPrompts = await client.listPrompts(MCP_STARTUP_TIMEOUT_MS);
      } catch {
        // server may not support prompts
      }
      if (this.clients.get(name) !== client) return;
      const promptNamespacedNames: string[] = [];
      for (const prompt of serverPrompts) {
        const namespacedName = `mcp__${name}__${prompt.name}`;
        this.prompts.push({
          serverName: name,
          namespacedName,
          definition: prompt,
          client,
        });
        promptNamespacedNames.push(namespacedName);
      }

      let serverResources: McpResourceDefinition[] = [];
      try {
        serverResources = await client.listResources(MCP_STARTUP_TIMEOUT_MS);
      } catch {
        // server may not support resources
      }
      if (this.clients.get(name) !== client) return;
      const resourceNamespacedNames: string[] = [];
      for (const resource of serverResources) {
        const namespacedName = `mcp__${name}__${resource.name}`;
        this.resources.push({
          serverName: name,
          namespacedName,
          definition: resource,
          client,
        });
        resourceNamespacedNames.push(namespacedName);
      }

      this.setStatus({
        name,
        status: "ready",
        connected: true,
        toolCount: serverTools.length,
        tools: toolNamespacedNames,
        promptCount: serverPrompts.length,
        prompts: promptNamespacedNames,
        resourceCount: serverResources.length,
        resources: resourceNamespacedNames,
      });
    } catch (err) {
      if (this.disposed || this.clients.get(name) !== client) return;
      this.clients.delete(name);
      client?.disconnect();
      const message = !client ? "Invalid MCP server configuration." : err instanceof Error ? err.message : String(err);
      this.setStatus({
        name,
        status: "failed",
        connected: false,
        error: message,
        toolCount: 0,
        tools: [],
        promptCount: 0,
        prompts: [],
        resourceCount: 0,
        resources: [],
      });
    }
  }

  private onServerCrash(name: string, reason: string): void {
    if (this.disposed) return;
    this.clients.delete(name);
    this.tools = this.tools.filter((t) => t.serverName !== name);
    this.prompts = this.prompts.filter((p) => p.serverName !== name);
    this.resources = this.resources.filter((r) => r.serverName !== name);
    this.onToolsListChanged?.();
    this.setStatus({
      name,
      status: "failed",
      connected: false,
      error: reason,
      toolCount: 0,
      tools: [],
      promptCount: 0,
      prompts: [],
      resourceCount: 0,
      resources: [],
    });
  }

  getStatus(): McpServerStatus[] {
    const result = [...this.serverStatuses];
    const knownNames = new Set(result.map((s) => s.name));
    for (const name of this.configuredServerNames) {
      if (!knownNames.has(name)) {
        result.push({
          name,
          status: "starting",
          connected: false,
          toolCount: 0,
          tools: [],
          promptCount: 0,
          prompts: [],
          resourceCount: 0,
          resources: [],
        });
      }
    }
    return result;
  }

  private getToolSchema(tool: McpToolDefinition): PreparedMcpInputSchema {
    let schema = this.toolSchemas.get(tool);
    if (!schema) {
      schema = prepareMcpInputSchema(tool.inputSchema);
      this.toolSchemas.set(tool, schema);
    }
    return schema;
  }

  getMcpToolDefinitions(): ToolDefinition[] {
    return this.tools.map((t) => ({
      type: "function" as const,
      function: {
        name: t.namespacedName,
        description: this.buildMcpToolDescription(t),
        parameters: this.getToolSchema(t.definition).parameters,
      },
    }));
  }

  isMcpTool(name: string): boolean {
    return name.startsWith("mcp__");
  }

  async executeMcpTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs = MCP_CALL_TOOL_TIMEOUT_MS,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; name: string; output?: string; error?: string }> {
    signal?.throwIfAborted();
    const tool = this.tools.find((t) => t.namespacedName === name);
    if (!tool) {
      return { ok: false, name, error: `Unknown MCP tool: ${name}` };
    }

    try {
      const validationError = this.getToolSchema(tool.definition).validateArguments?.(args);
      if (validationError) return { ok: false, name, error: validationError };
      const result = await tool.client.callTool(tool.originalName, args, timeoutMs, signal);
      signal?.throwIfAborted();
      const text = result.content
        .filter((c) => c.type === "text" && c.text)
        .map((c) => c.text)
        .join("\n");
      return {
        ok: !result.isError,
        name,
        output: text || JSON.stringify(result.content),
      };
    } catch (err) {
      signal?.throwIfAborted();
      return {
        ok: false,
        name,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getMcpPrompt(
    name: string,
    args: Record<string, unknown>
  ): Promise<{ ok: boolean; name: string; output?: string; error?: string }> {
    const prompt = this.prompts.find((p) => p.namespacedName === name);
    if (!prompt) {
      return { ok: false, name, error: `Unknown MCP prompt: ${name}` };
    }

    try {
      const result = await prompt.client.getPrompt(prompt.definition.name, args);
      const text = result.messages
        .filter((m) => m.content.type === "text" && m.content.text)
        .map((m) => `[${m.role}] ${m.content.text}`)
        .join("\n");
      return {
        ok: true,
        name,
        output: text || JSON.stringify(result),
      };
    } catch (err) {
      return {
        ok: false,
        name,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async readMcpResource(
    name: string,
    uri: string
  ): Promise<{ ok: boolean; name: string; output?: string; error?: string }> {
    const resource = this.resources.find((r) => r.namespacedName === name);
    if (!resource) {
      return { ok: false, name, error: `Unknown MCP resource: ${name}` };
    }

    try {
      const result = await resource.client.readResource(uri);
      const text = result.contents
        .filter((c) => c.text)
        .map((c) => c.text)
        .join("\n");
      return {
        ok: true,
        name,
        output: text || JSON.stringify(result.contents),
      };
    } catch (err) {
      return {
        ok: false,
        name,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  disconnect(): void {
    this.disposed = true;
    for (const client of this.clients.values()) {
      client.disconnect();
    }
    this.clients.clear();
    this.tools = [];
    this.prompts = [];
    this.resources = [];
    this.serverStatuses = [];
    this.configuredServerNames = [];
    this.serverConfigs = {};
    this.initialized = false;
  }

  private async refreshServerTools(serverName: string, client: McpConnection): Promise<void> {
    const serverTools = await client.listTools(MCP_STARTUP_TIMEOUT_MS);
    if (this.clients.get(serverName) !== client) return;
    this.tools = this.tools.filter((t) => t.serverName !== serverName);
    const toolNamespacedNames: string[] = [];
    const usedToolNames = new Set(this.tools.map((tool) => tool.namespacedName));
    for (const tool of serverTools) {
      const namespacedName = buildMcpNamespacedName(serverName, tool.name, usedToolNames);
      usedToolNames.add(namespacedName);
      this.tools.push({
        serverName,
        originalName: tool.name,
        namespacedName,
        definition: tool,
        client,
      });
      toolNamespacedNames.push(namespacedName);
    }
    const existing = this.serverStatuses.find((s) => s.name === serverName);
    if (existing) {
      existing.toolCount = serverTools.length;
      existing.tools = toolNamespacedNames;
    }
    this.onToolsListChanged?.();
  }

  setOnToolsListChanged(handler: () => void): void {
    this.onToolsListChanged = handler;
  }

  setOnStatusChanged(handler: () => void): void {
    this.onStatusChanged = handler;
  }

  private setStatus(status: McpServerStatus): void {
    if (this.disposed) return;
    const index = this.serverStatuses.findIndex((s) => s.name === status.name);
    if (index === -1) {
      this.serverStatuses.push(status);
    } else {
      this.serverStatuses[index] = status;
    }
    this.onStatusChanged?.();
  }

  private buildMcpToolDescription(tool: McpToolEntry): string {
    const description = tool.definition.description?.trim();
    const source = `${tool.serverName}: ${tool.originalName}`;
    if (!description) {
      return source;
    }
    if (tool.namespacedName === buildRawMcpNamespacedName(tool.serverName, tool.originalName)) {
      return description;
    }
    return `${description}\nMCP source: ${source}`;
  }
}

function buildRawMcpNamespacedName(serverName: string, toolName: string): string {
  return `mcp__${serverName}__${toolName}`;
}

function sanitizeApiToolNamePart(value: string): string {
  const sanitized = value.replace(/[^a-zA-Z0-9_-]/g, "_");
  return sanitized || "unnamed";
}

function fitApiToolName(name: string, rawName: string): string {
  if (API_TOOL_NAME_PATTERN.test(name) && name.length <= API_TOOL_NAME_MAX_LENGTH) {
    return name;
  }
  return fitApiToolNameWithSuffix(name, `_${hashToolName(rawName)}`);
}

function fitApiToolNameWithSuffix(name: string, suffix: string): string {
  const maxPrefixLength = API_TOOL_NAME_MAX_LENGTH - suffix.length;
  const prefix = name.slice(0, Math.max(1, maxPrefixLength));
  return `${prefix}${suffix}`;
}

function hashToolName(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}
