import { Readable, Writable } from "node:stream";
import path from "node:path";
import { homedir } from "node:os";
import fs from "node:fs";
import {
  agent,
  methods,
  ndJsonStream,
  RequestError,
  PROTOCOL_VERSION,
  type ClientCapabilities,
  type AgentContext,
  type McpServer,
  type SessionInfo,
} from "@agentclientprotocol/sdk";
import { getProjectCode, getSourceRoot, isValidSessionId, type SessionsIndex } from "@vegamo/deepcode-core";
import { Configuration, requireAuth } from "./config";
import { Session } from "./session";
import { labels } from "./labels";

export interface AcpOptions {
  version: string;
  settingsFile?: string;
  input?: Readable;
  output?: Writable;
}

function directory(cwd: string) {
  if (!path.isAbsolute(cwd) || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
    throw RequestError.invalidParams(undefined, "Invalid working directory");
  return path.resolve(cwd);
}

function history(cwd?: string, mainOnly = false) {
  const projects = path.join(homedir(), ".deepcode", "projects");
  if (!fs.existsSync(projects)) return [];
  const result: { info: SessionInfo; source: string }[] = [];
  const source = cwd && getSourceRoot(cwd);
  for (const project of source ? [getProjectCode(source)] : fs.readdirSync(projects)) {
    try {
      const data: SessionsIndex = JSON.parse(
        fs.readFileSync(path.join(projects, project, "sessions-index.json"), "utf8")
      );
      const root = data.originalPath;
      if (!root || !path.isAbsolute(root) || getProjectCode(root) !== project || (source && root !== source)) continue;
      for (const entry of data.entries) {
        if (mainOnly && entry.subagent) continue;
        const directory = entry.workingDirectory ?? entry.worktreePath ?? root;
        if (isValidSessionId(entry.id) && (!cwd || directory === cwd))
          result.push({
            source: root,
            info: { sessionId: entry.id, cwd: directory, title: entry.summary, updatedAt: entry.updateTime },
          });
      }
    } catch {
      /* A missing or corrupt index must not hide other projects. */
    }
  }
  return result;
}

type OpenParams = { cwd: string; sessionId?: string; mcpServers?: McpServer[] };
function modelParams(input: unknown) {
  const params = input as { sessionId?: unknown; modelId?: unknown } | null;
  if (typeof params?.sessionId !== "string" || typeof params.modelId !== "string") throw RequestError.invalidParams();
  return { sessionId: params.sessionId, modelId: params.modelId };
}

export function createServer(options: AcpOptions) {
  const sessions = new Map<string, Session>();
  const file = options.settingsFile ? path.resolve(options.settingsFile) : undefined;
  let caps: ClientCapabilities = {};
  let authCwd = process.cwd();
  function get(id: string) {
    const session = sessions.get(id);
    if (!session) throw RequestError.invalidParams(undefined, "Unknown session");
    return session;
  }
  function configure(id: string, key: string, value: unknown) {
    const session = get(id);
    if (session.busy) throw RequestError.invalidRequest(undefined, "Session busy");
    return session.configure(key, value);
  }
  async function close(id: string) {
    const session = sessions.get(id);
    if (session) {
      await session.close();
      if (sessions.get(id) === session) sessions.delete(id);
    }
    return {};
  }
  async function open(client: AgentContext, params: OpenParams, action: "new" | "load" | "resume" | "fork") {
    const cwd = directory(params.cwd);
    authCwd = cwd;
    requireAuth(cwd, file);
    const config = new Configuration(cwd, file, params.mcpServers ?? []);
    let id = action === "new" ? crypto.randomUUID() : (params.sessionId ?? "");
    if (action !== "new") {
      if (!isValidSessionId(id) || !history(cwd).some(({ info }) => info.sessionId === id))
        throw RequestError.invalidParams(undefined, "Unknown session");
      if (sessions.get(id)?.busy) throw RequestError.invalidRequest(undefined, "Session busy");
      if (action === "fork") {
        const source = new Session(id, config, client, caps);
        try {
          id = source.manager.forkSession(id);
        } finally {
          source.manager.dispose();
        }
      } else if (sessions.has(id)) await close(id);
    }
    if (sessions.has(id)) throw RequestError.invalidRequest(undefined, "Session busy");
    const session = new Session(id, config, client, caps);
    sessions.set(id, session);
    try {
      const state = await session.open(action === "load");
      return { sessionId: id, ...state };
    } catch (error) {
      if (sessions.get(id) === session) await close(id);
      throw error;
    }
  }
  const api = methods.agent.session;
  const app = agent({ name: "deepcode" })
    .onRequest(methods.agent.initialize, ({ params }) => {
      caps = params.clientCapabilities ?? {};
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: "DeepCode", version: options.version },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true, audio: false },
          sessionCapabilities: { list: {}, resume: {}, close: {}, delete: {}, fork: {} },
          mcpCapabilities: { http: true, sse: true },
        },
        authMethods: [
          {
            id: "api-key",
            type: "env_var" as const,
            name: labels.apiKey,
            vars: [{ name: "DEEPCODE_API_KEY", secret: true }],
          },
          { id: "plus", type: "terminal" as const, name: labels.auth, args: ["--plus"], env: {} },
        ],
      };
    })
    .onRequest(methods.agent.authenticate, ({ params }) => {
      if (params.methodId !== "plus" && params.methodId !== "api-key") throw RequestError.invalidParams();
      requireAuth(authCwd, file);
      return {};
    })
    .onRequest(api.new, ({ params, client }) => open(client, params, "new"))
    .onRequest(api.load, async ({ params, client }) => {
      const { modes, configOptions } = await open(client, params, "load");
      return { modes, configOptions };
    })
    .onRequest(api.resume, async ({ params, client }) => {
      const { modes, configOptions } = await open(client, params, "resume");
      return { modes, configOptions };
    })
    .onRequest(api.fork, ({ params, client }) => open(client, params, "fork"))
    .onRequest(api.list, ({ params }) => {
      const cwd = params.cwd == null ? undefined : directory(params.cwd);
      const rows = history(cwd, true)
        .map((row) => row.info)
        .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.sessionId.localeCompare(b.sessionId));
      const start = params.cursor == null ? 0 : rows.findIndex((row) => row.sessionId === params.cursor) + 1;
      if (params.cursor != null && !start) throw RequestError.invalidParams();
      const page = rows.slice(start, start + 50);
      return { sessions: page, nextCursor: start + page.length < rows.length ? page.at(-1)?.sessionId : null };
    })
    .onRequest(api.close, ({ params }) => close(params.sessionId))
    .onRequest(api.delete, async ({ params, client }) => {
      const id = params.sessionId;
      const session = sessions.get(id);
      if (session) {
        await close(id);
        session.manager.deleteSession(id);
      } else {
        const record = history().find(({ info }) => info.sessionId === id);
        if (!record) throw RequestError.invalidParams();
        const temp = new Session(id, new Configuration(record.source, file, []), client, caps);
        try {
          temp.manager.deleteSession(id);
        } finally {
          temp.manager.dispose();
        }
      }
      return {};
    })
    .onRequest(api.prompt, ({ params, signal }) => get(params.sessionId).prompt(params.prompt, signal))
    .onNotification(api.cancel, ({ params }) => {
      const session = sessions.get(params.sessionId);
      if (!session) return;
      // A directly resumed child runs in its own ACP session, including its parent's follow-up.
      const tree = session.manager.listAgentTree(session.id);
      if (tree[0]?.id === session.id) {
        for (const child of tree.slice(1)) sessions.get(child.id)?.cancel(session.id);
      }
      session.cancel();
    })
    .onRequest(api.setMode, ({ params }) => {
      configure(params.sessionId, "mode", params.modeId);
      return {};
    })
    .onRequest(api.setConfigOption, ({ params }) => configure(params.sessionId, params.configId, params.value))
    .onRequest("session/set_model", modelParams, ({ params }) => {
      configure(params.sessionId, "model", params.modelId);
      return {};
    });
  return {
    app,
    dispose: async () => {
      await Promise.all([...sessions.keys()].map(close));
    },
  };
}

export async function startAcpServer(options: AcpOptions): Promise<void> {
  const server = createServer(options);
  const input = options.input ?? process.stdin;
  const stream = ndJsonStream(Writable.toWeb(options.output ?? process.stdout), Readable.toWeb(input));
  const connection = server.app.connect(stream);
  const stop = () => {
    connection.close();
    input.destroy();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await connection.closed;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await server.dispose();
  }
}
