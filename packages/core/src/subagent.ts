import type { SessionEntry } from "./session";

export type SubagentTask = { description: string; prompt: string; name?: string };
export type SubagentLink = { sessionId: string; toolCallId: string; name: string; runId?: string };

export type SubagentInfo = {
  parentSessionId: string;
  rootSessionId: string;
  toolCallId: string;
  name: string;
  description: string;
  depth: number;
  delivery?: "pending" | "ready";
  ownerPid?: number;
  runId?: string;
  pendingResults?: { runId?: string; content: string }[];
};

export const SUBAGENT_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export function isValidSubagentName(name: string): boolean {
  return name !== "lead" && SUBAGENT_NAME_PATTERN.test(name);
}

export function normalizeSubagent(value: unknown, fallback: unknown): SubagentInfo | undefined {
  if (!value || typeof value !== "object") return;
  const {
    parentSessionId,
    rootSessionId,
    toolCallId,
    name,
    description,
    depth,
    delivery,
    ownerPid,
    runId,
    pendingResults,
    pendingResult,
  } = value as Record<string, unknown>;
  if (
    typeof parentSessionId !== "string" ||
    !parentSessionId ||
    typeof rootSessionId !== "string" ||
    !rootSessionId ||
    typeof toolCallId !== "string" ||
    !toolCallId ||
    typeof name !== "string" ||
    !name.split("/").every(isValidSubagentName) ||
    typeof description !== "string" ||
    typeof depth !== "number" ||
    name.split("/").length !== depth
  )
    return;
  // Older indexes held one result per child. Its missing run id matches legacy messages.
  const results = Array.isArray(pendingResults)
    ? pendingResults.filter(
        (item) =>
          item && typeof item.content === "string" && (item.runId === undefined || typeof item.runId === "string")
      )
    : [];
  if (delivery === "ready" && !results.length) {
    const content = pendingResult ?? fallback;
    results.push({ content: typeof content === "string" ? content : "" });
  }
  return {
    parentSessionId,
    rootSessionId,
    toolCallId,
    name,
    description,
    depth,
    delivery: delivery === "pending" ? "pending" : results.length ? "ready" : undefined,
    ownerPid: typeof ownerPid === "number" ? ownerPid : undefined,
    runId: typeof runId === "string" ? runId : undefined,
    pendingResults: results.length ? results : undefined,
  };
}

export function agentSubtree(entries: SessionEntry[], id: string): SessionEntry[] {
  const root = entries.find((entry) => entry.id === id);
  if (!root) return [];
  const children = new Map<string, SessionEntry[]>();
  for (const entry of entries) {
    if (!entry.subagent || entry.subagent.rootSessionId !== (root.subagent?.rootSessionId ?? id)) continue;
    const parent = entry.subagent.parentSessionId;
    const siblings = children.get(parent) ?? [];
    siblings.push(entry);
    children.set(parent, siblings);
  }
  const result: SessionEntry[] = [];
  const seen = new Set<string>();
  const visit = (entry: SessionEntry) => {
    if (seen.has(entry.id)) return;
    seen.add(entry.id);
    result.push(entry);
    children
      .get(entry.id)
      ?.sort((a, b) => a.createTime.localeCompare(b.createTime))
      .forEach(visit);
  };
  visit(root);
  return result;
}

/** Project unfinished work up the tree without treating a saved wait as proof of work. */
export function reconcileAgentWaits(entries: SessionEntry[], changed?: Set<SessionEntry>): void {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const waiting = new Set<string>();
  for (const { subagent, status } of entries) {
    if (!subagent) continue;
    const active =
      status === "pending" || status === "processing" || status === "ask_permission" || status === "waiting_for_user";
    if (!active && !subagent.delivery) continue;
    let parent = byId.get(subagent.parentSessionId);
    // A stopped parent may retain an undelivered result for a later resume.
    // Only live work, including manual turns, should propagate past that stop.
    if (!active && parent?.status !== "completed" && parent?.status !== "waiting_for_agent") continue;
    while (parent && !waiting.has(parent.id)) {
      waiting.add(parent.id);
      parent = parent.subagent && byId.get(parent.subagent.parentSessionId);
    }
  }
  for (const entry of entries) {
    if (entry.status !== "completed" && entry.status !== "waiting_for_agent") continue;
    const status = waiting.has(entry.id) ? "waiting_for_agent" : "completed";
    if (entry.status === status) continue;
    entry.status = status;
    changed?.add(entry);
  }
}
