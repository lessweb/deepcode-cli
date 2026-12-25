import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { CallToolResultSchema, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpConnection } from "./mcp-client";
import { isValidRemoteMcpServer, type McpRemoteServerConfig } from "../settings";
import { APP_IDENTITY, attributionHeaders } from "../common/attribution";

async function collectPages<T>(
  fetchPage: (cursor?: string) => Promise<{ values: T[]; nextCursor?: string }>
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const { values, nextCursor } = await fetchPage(cursor);
    items.push(...values);
    if (!nextCursor) return items;
    cursor = nextCursor;
  }
  throw new Error("MCP server returned too many pages.");
}

// Transport errors can contain the request URL, headers or response body.
async function remoteRequest<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === -32001 || (error instanceof Error && error.name === "TimeoutError"))
      throw new Error("MCP request timed out.");
    const status = typeof code === "number" && code >= 400 && code < 600 ? ` (HTTP ${code})` : "";
    throw new Error(`Remote MCP request failed${status}.`);
  }
}

export function createRemoteClient(
  config: McpRemoteServerConfig,
  onNotification: (method: string) => void,
  onDisconnect: (reason: string) => void
): McpConnection {
  if (!isValidRemoteMcpServer(config)) throw new Error("Invalid MCP server configuration.");
  const sdk = new Client({ name: APP_IDENTITY.product, version: APP_IDENTITY.version });
  const options = { requestInit: { headers: { ...config.headers, ...attributionHeaders() } } };
  const url = new URL(config.url);
  const transport =
    config.type === "http" ? new StreamableHTTPClientTransport(url, options) : new SSEClientTransport(url, options);
  const closed = new AbortController();
  let connected = false;

  sdk.setNotificationHandler(ToolListChangedNotificationSchema, ({ method }) => onNotification(method));
  sdk.onclose = () => {
    if (connected && !closed.signal.aborted) onDisconnect("Remote MCP server disconnected.");
    connected = false;
  };
  return {
    async connect(timeout) {
      // SDK request timeouts start after the SSE endpoint handshake.
      const timer = setTimeout(() => closed.abort(new DOMException("Timeout", "TimeoutError")), timeout);
      const signal = closed.signal;
      try {
        await remoteRequest(() =>
          Promise.race([
            sdk.connect(transport, { timeout, signal }),
            new Promise<never>((_, reject) =>
              signal.addEventListener("abort", () => reject(signal.reason), { once: true })
            ),
          ])
        );
        connected = true;
      } finally {
        clearTimeout(timer);
      }
    },
    disconnect() {
      closed.abort();
      const close = () => {
        void sdk.close().catch(() => {});
      };
      if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
        const timer = setTimeout(close, 1000);
        void transport
          .terminateSession()
          .catch(() => {})
          .finally(() => {
            clearTimeout(timer);
            close();
          });
      } else close();
    },
    async listTools(timeout) {
      if (!sdk.getServerCapabilities()?.tools) return [];
      return remoteRequest(() =>
        collectPages(async (cursor) => {
          const { tools, nextCursor } = await sdk.listTools({ cursor }, { timeout });
          return { values: tools, nextCursor };
        })
      );
    },
    async callTool(name, args, timeout, signal) {
      return remoteRequest(() =>
        sdk.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema, {
          timeout,
          signal,
        })
      );
    },
    async listPrompts(timeout) {
      if (!sdk.getServerCapabilities()?.prompts) return [];
      return remoteRequest(() =>
        collectPages(async (cursor) => {
          const { prompts, nextCursor } = await sdk.listPrompts({ cursor }, { timeout });
          return { values: prompts, nextCursor };
        })
      );
    },
    async getPrompt(name, args, timeout = 30_000) {
      const values = Object.fromEntries(Object.entries(args).map(([key, value]) => [key, String(value)]));
      return remoteRequest(() => sdk.getPrompt({ name, arguments: values }, { timeout }));
    },
    async listResources(timeout) {
      if (!sdk.getServerCapabilities()?.resources) return [];
      return remoteRequest(() =>
        collectPages(async (cursor) => {
          const { resources, nextCursor } = await sdk.listResources({ cursor }, { timeout });
          return { values: resources, nextCursor };
        })
      );
    },
    async readResource(uri, timeout = 30_000) {
      return remoteRequest(() => sdk.readResource({ uri }, { timeout }));
    },
  };
}
