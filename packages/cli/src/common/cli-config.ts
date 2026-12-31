import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { McpServerConfig } from "@vegamo/deepcode-core";
import {
  createClaudeMemClient,
  getClaudeMemHostedMcpConfig,
  getClaudeMemStdioMcpConfig,
  type ClaudeMemClient,
} from "./claude-mem";

export type PersistedRawMode = "lite" | "normal";

export type ClaudeMemMcpPresetMode = "stdio" | "hosted";

export interface ClaudeMemCliPreferences {
  enabled: boolean;
  mcpPreset?: ClaudeMemMcpPresetMode;
  baseUrl?: string;
  project?: string;
  allowRemote: boolean;
  allowSave: boolean;
}

function getCliConfigPath(): string {
  return path.join(os.homedir(), ".deepcode", "cli.json");
}

function readCliConfig(): Record<string, unknown> {
  let content: string;
  try {
    content = fs.readFileSync(getCliConfigPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const config: unknown = JSON.parse(content);
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Invalid CLI configuration.");
  }
  return config as Record<string, unknown>;
}

export function readRawMode(): PersistedRawMode {
  try {
    return readCliConfig().rawMode === "normal" ? "normal" : "lite";
  } catch {
    return "lite";
  }
}

export function writeRawMode(rawMode: PersistedRawMode): void {
  const config = { ...readCliConfig(), rawMode };
  const configPath = getCliConfigPath();
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const temporaryPath = `${configPath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    fs.renameSync(temporaryPath, configPath);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}

export function readClaudeMemPreferences(env: NodeJS.ProcessEnv = process.env): ClaudeMemCliPreferences {
  let raw: Record<string, unknown> = {};
  try {
    const config = readCliConfig();
    if (config.claudeMem && typeof config.claudeMem === "object" && !Array.isArray(config.claudeMem)) {
      raw = config.claudeMem as Record<string, unknown>;
    }
  } catch {
    raw = {};
  }

  const envEnabled = env.DEEPCODE_CLAUDE_MEM_ENABLED?.trim().toLowerCase() === "true";
  const enabled = raw.enabled === true || envEnabled;
  const mcpPreset = raw.mcpPreset === "stdio" || raw.mcpPreset === "hosted" ? raw.mcpPreset : undefined;

  return {
    enabled,
    ...(mcpPreset ? { mcpPreset } : {}),
    ...(typeof raw.baseUrl === "string" && raw.baseUrl.trim() ? { baseUrl: raw.baseUrl.trim() } : {}),
    ...(typeof raw.project === "string" && raw.project.trim() ? { project: raw.project.trim() } : {}),
    allowRemote: raw.allowRemote === true,
    allowSave: raw.allowSave === true,
  };
}

export function resolveClaudeMemMcpServers(
  existingServers: Record<string, McpServerConfig> | undefined,
  env: NodeJS.ProcessEnv = process.env
): Record<string, McpServerConfig> | undefined {
  const prefs = readClaudeMemPreferences(env);
  if (!prefs.enabled || !prefs.mcpPreset) {
    return existingServers;
  }
  const current = existingServers ?? {};
  if (Object.hasOwn(current, "claude-mem")) {
    return existingServers;
  }
  const preset = prefs.mcpPreset === "hosted" ? getClaudeMemHostedMcpConfig() : getClaudeMemStdioMcpConfig();
  return { ...current, "claude-mem": preset };
}

export function createConfiguredClaudeMemClient(
  options: { projectRoot?: string; env?: NodeJS.ProcessEnv } = {}
): ClaudeMemClient {
  const env = options.env ?? process.env;
  const prefs = readClaudeMemPreferences(env);
  return createClaudeMemClient({
    enabled: prefs.enabled,
    baseUrl: prefs.baseUrl,
    project: prefs.project,
    workspaceDir: prefs.project ? undefined : options.projectRoot,
    allowRemote: prefs.allowRemote,
    allowSave: prefs.allowSave,
    env,
  });
}
