import React, { useEffect, useRef, useState } from "react";
import { Box, Text, useInput, useWindowSize } from "ink";
import type { SessionManager, WorktreeEntry } from "@vegamo/deepcode-core";

type Props = {
  manager: SessionManager;
  onCancel: () => void;
  onNew: (error?: string) => Promise<void>;
  onResume: (path: string, onBack: () => void) => React.ReactElement;
};

type Confirmation = Awaited<ReturnType<SessionManager["prepareWorktreeDelete"]>> & { path: string };

function errorMessage(error: unknown): string {
  if (error instanceof Error && "stderr" in error && typeof error.stderr === "string" && error.stderr.trim()) {
    return error.stderr.trim().replace(/\p{Cc}/gu, " ");
  }
  return error instanceof Error ? error.message : String(error);
}

export function WorktreeList({ manager, onCancel, onNew, onResume }: Props): React.ReactElement {
  const { columns, rows } = useWindowSize();
  const [entries, setEntries] = useState<WorktreeEntry[]>([]);
  const [scope, setScope] = useState<string>();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(true);
  const running = useRef(false);

  useEffect(() => {
    void manager
      .listWorktrees()
      .then(setEntries, (reason) => setError(errorMessage(reason)))
      .finally(() => setPending(false));
  }, [manager]);

  const needle = query.trim().toLowerCase();
  const filtered = entries.filter(
    ({ path, branch }) => path.toLowerCase().includes(needle) || branch?.toLowerCase().includes(needle)
  );
  const height = Math.max(5, Math.min(rows - 1, 30));
  const pageSize = Math.max(1, Math.floor((height - 10) / 2));
  const cursor = Math.max(0, Math.min(index, filtered.length - 1));
  const offset = Math.max(0, cursor - pageSize + 1);
  const selected = filtered[cursor];

  async function run(action: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setPending(true);
    setError("");
    try {
      await action();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      running.current = false;
      setPending(false);
    }
  }

  async function start(path?: string) {
    await manager.startWorktreeSession(path);
    await onNew();
  }

  async function remove(target: Confirmation) {
    setConfirmation(undefined);
    const previousDirectory = manager.getWorkingDirectory();
    try {
      await manager.deleteWorktree(target.path, target.token);
    } catch (reason) {
      // The directory may already be gone if deleting the branch failed.
      if (manager.getWorkingDirectory() !== previousDirectory) {
        await onNew(errorMessage(reason));
        return;
      }
      setEntries(await manager.listWorktrees());
      throw reason;
    }
    if (manager.getWorkingDirectory() !== previousDirectory) await onNew();
    else setEntries(await manager.listWorktrees());
  }

  useInput(
    (input, key) => {
      if (pending || running.current) return;
      if (confirmation) {
        if (key.escape) setConfirmation(undefined);
        else if (key.return) void run(() => remove(confirmation));
        return;
      }
      setError("");
      if (key.ctrl) {
        if (input === "a") void run(() => start());
        if (input === "r" && selected) setScope(selected.path);
        if (input === "c") onCancel();
        return;
      }
      if (key.escape) {
        if (!query) return onCancel();
        setQuery("");
        setIndex(0);
      } else if (key.upArrow || key.pageUp) setIndex(Math.max(0, cursor - (key.pageUp ? pageSize : 1)));
      else if (key.downArrow || key.pageDown)
        setIndex(Math.max(0, Math.min(filtered.length - 1, cursor + (key.pageDown ? pageSize : 1))));
      else if (key.home) setIndex(0);
      else if (key.end) setIndex(Math.max(0, filtered.length - 1));
      else if (key.return) {
        if (selected) void run(() => start(selected.path));
      } else if (key.backspace && query) {
        setQuery(query.slice(0, -1));
        setIndex(0);
      } else if (key.delete || key.backspace) {
        if (!selected) return;
        if (selected.source) return setError("The source checkout cannot be deleted.");
        void run(async () => {
          const details = await manager.prepareWorktreeDelete(selected.path);
          setConfirmation({ ...details, path: selected.path });
        });
      } else if (input && !key.meta && !key.tab && !key.leftArrow && !key.rightArrow) {
        setQuery(query + input);
        setIndex(0);
      }
    },
    { isActive: !scope }
  );

  if (scope) return onResume(scope, () => setScope(undefined));

  return (
    <Box flexDirection="column" width={Math.max(20, columns - 6)} height={height} paddingX={1} marginTop={1}>
      <Box flexDirection="column" borderStyle="round" borderDimColor flexGrow={1} paddingX={1}>
        <Text bold color="cyanBright">
          Worktrees ({filtered.length}/{entries.length})
        </Text>
        <Text dimColor wrap="truncate-start">
          {query ? `Search: ${query}|` : "Type to search…"}
        </Text>
        <Box
          flexDirection="column"
          flexGrow={1}
          borderStyle="round"
          borderDimColor
          borderLeft={false}
          borderRight={false}
        >
          {!pending && !error && !selected && <Text color="yellow">No matching worktrees.</Text>}
          {filtered.slice(offset, offset + pageSize).map((entry) => (
            <Box key={entry.path} flexDirection="column">
              <Box>
                <Text bold={entry === selected} color={entry === selected ? "#229ac3" : undefined} wrap="truncate-end">
                  {entry === selected ? "> " : "  "}
                  {entry.branch ?? "detached HEAD"}
                </Text>
                <Box flexShrink={0}>
                  {entry.path === confirmation?.path ? (
                    <Text color="yellow"> [Delete? Enter=yes, Esc=no]</Text>
                  ) : (
                    <Text dimColor>
                      {entry.source && " (source checkout)"}
                      {entry.locked && " (locked)"}
                      {entry.missing && " (missing)"}
                      {entry.current && " ← current"}
                    </Text>
                  )}
                </Box>
              </Box>
              <Text dimColor wrap="truncate-middle">
                {"  "}
                {entry.path.replace(/\p{Cc}/gu, " ")}
              </Text>
            </Box>
          ))}
        </Box>
        {error && <Text color="red">{error}</Text>}
        {pending ? (
          <Text dimColor>Loading…</Text>
        ) : confirmation ? (
          <Box flexDirection="column">
            <Text color="yellow">
              {selected.branch ? "Delete this worktree and its local branch?" : "Delete this worktree?"}
            </Text>
            {confirmation.dirty && <Text color="red">Uncommitted changes will be lost.</Text>}
            {confirmation.unmerged && <Text color="red">This worktree has unmerged commits.</Text>}
          </Box>
        ) : (
          <Box flexDirection="column">
            <Text dimColor>
              Type to search · ↑/↓ navigate · PgUp/PgDn page · Enter select · Esc {query ? "clear search" : "cancel"}
            </Text>
            <Text dimColor>Ctrl+a add · Ctrl+r resume{selected && !selected.source && " · Del delete"}</Text>
          </Box>
        )}
      </Box>
    </Box>
  );
}
