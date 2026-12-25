import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { getProjectCode, SessionManager } from "../session";
import { getSourceRoot } from "../worktrees";

function fixture(t: TestContext) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "deepcode-worktrees-")));
  const source = path.join(home, "source");
  const linked = path.join(home, "external checkout");
  const original = { ...process.env };
  process.env.HOME = process.env.USERPROFILE = home;
  const managers: SessionManager[] = [];
  t.after(() => {
    managers.forEach((manager) => manager.dispose());
    for (const key of ["HOME", "USERPROFILE"]) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
  fs.mkdirSync(source);
  git(source, "init", "-b", "main");
  git(source, "config", "user.name", "Test");
  git(source, "config", "user.email", "test@example.org");
  git(source, "commit", "--allow-empty", "-m", "source");
  git(source, "worktree", "add", "-b", "topic/a", linked);
  git(linked, "commit", "--allow-empty", "-m", "other");
  function open(root: string, settings: { maxSessionEntries?: number } = {}) {
    const client = (dir: string) => () => ({ client: {} as any, model: dir, thinkingEnabled: false });
    const manager = new SessionManager({
      projectRoot: root,
      createOpenAIClient: client(root),
      createOpenAIClientForRoot: client,
      getResolvedSettings: () => ({ model: root }),
      getResolvedSettingsForRoot: (dir) => ({ model: dir, history: { persistence: "none", maxBytes: 0 }, ...settings }),
      renderMarkdown: (text) => text,
      onAssistantMessage: () => {},
    });
    const internal = manager as any;
    manager.listSkills = async () => [];
    internal.maybeGenerateSessionTitle = () => {};
    internal.reportNewPrompt = () => {};
    internal.requestSessionCompletion = async () => ({ choices: [{ message: { content: "done" } }] });
    managers.push(manager);
    return manager;
  }
  return { home, source, linked, git, open };
}

test("all checkouts share one index, fork and resume preserve the directory, add uses the bound HEAD", async (t) => {
  const { source, linked, home, git, open } = fixture(t);
  const app = open(linked);
  assert.equal(getSourceRoot(linked), source);
  assert.deepEqual(
    (await app.listWorktrees()).map((w) => [w.path, w.current, w.source]),
    [
      [source, false, true],
      [linked, true, false],
    ]
  );
  app.setActiveSessionId("not-yet-persisted");
  assert.equal(app.getWorkingDirectory(), linked);
  const first = await app.createSession({ text: "one" });
  const main = open(source);
  assert.equal(main.getSession(first)?.worktreePath, linked);
  main.setActiveSessionId(first);
  assert.equal(main.getWorkingDirectory(), linked);
  const [execution] = await (main as any).toolExecutor.executeToolCalls(first, [
    { id: "cwd", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "pwd" }) } },
  ]);
  assert.equal(fs.realpathSync.native(execution.result.metadata.cwd), linked);
  const fork = main.forkSession(first);
  assert.equal(main.getSession(fork)?.worktreePath, linked);
  await main.startWorktreeSession();
  const added = main.getWorkingDirectory();
  assert.equal(main.getActiveSessionId(), null);
  assert.equal(main.listSessions().length, 2);
  assert.equal(path.dirname(added), path.join(source, ".agents", "worktrees"));
  assert.match(path.basename(added), /^deepcode-[a-f0-9]{8}$/);
  assert.equal(git(added, "branch", "--show-current"), path.basename(added));
  assert.equal(git(added, "rev-parse", "HEAD"), git(linked, "rev-parse", "HEAD"));
  assert.equal(git(source, "status", "--porcelain"), "");
  const next = await main.createSession({ text: "two" });
  assert.equal(app.getSession(next)?.worktreePath, added);
  assert.equal(open(added).listSessions().length, 3);
  const projects = path.join(home, ".deepcode", "projects");
  assert.deepEqual(fs.readdirSync(projects), [getProjectCode(source)]);
  const index = JSON.parse(fs.readFileSync(path.join(projects, getProjectCode(source), "sessions-index.json"), "utf8"));
  assert.equal(index.originalPath, source);
  assert.ok(fs.existsSync(path.join(projects, getProjectCode(source), next + ".jsonl")));
  await main.startWorktreeSession(source);
  assert.equal(main.getWorkingDirectory(), source);
});

test("forced removal requires a fresh confirmation and leaves read-only history for the deleted checkout", async (t) => {
  const { source, linked, open, git } = fixture(t);
  const manager = open(linked);
  const id = await manager.createSession({ text: "save me" });
  await assert.rejects(manager.prepareWorktreeDelete(source), /source checkout/);
  await assert.rejects(manager.prepareWorktreeDelete(path.dirname(source)), /unavailable/);
  git(source, "worktree", "lock", linked);
  await assert.rejects(manager.prepareWorktreeDelete(linked), /locked/);
  git(source, "worktree", "unlock", linked);
  const old = await manager.prepareWorktreeDelete(linked);
  assert.equal(old.dirty, false);
  fs.writeFileSync(path.join(linked, "dirty"), "unsaved");
  await assert.rejects(manager.deleteWorktree(linked, old.token), /changed/);
  assert.ok(fs.existsSync(linked));
  const confirmation = await manager.prepareWorktreeDelete(linked);
  assert.ok(confirmation.dirty && confirmation.unmerged);
  const cwd = process.cwd();
  try {
    process.chdir(linked);
    await manager.deleteWorktree(linked, confirmation.token);
    assert.equal(process.cwd(), source);
  } finally {
    process.chdir(cwd);
  }
  assert.equal(manager.getWorkingDirectory(), source);
  assert.equal(manager.getActiveSessionId(), null);
  assert.equal(fs.existsSync(linked), false);
  assert.equal(git(source, "branch", "--list", "topic/a"), "");
  manager.setActiveSessionId(id);
  assert.ok(manager.isWorktreeMissing(id));
  assert.ok(manager.listSessionMessages(id).some((m) => m.content === "save me"));
  await assert.rejects(manager.handleUserPrompt({ text: "blocked" }), /unavailable/);
  assert.throws(() => manager.restoreSessionCode(id, "any"), /unavailable/);
  manager.setActiveSessionId(null);
  assert.equal(manager.getWorkingDirectory(), source);
});

test("a pending turn retains its tools, client and settings after switching checkouts", async (t) => {
  const { source, linked, open } = fixture(t);
  const manager = open(source);
  const internal = manager as any;
  let start!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const release = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let observed: string[] = [];
  internal.requestSessionCompletion = async () => {
    start();
    await release;
    observed = [
      internal.toolExecutor.projectRoot,
      internal.createOpenAIClient().model,
      internal.getResolvedSettings().model,
    ];
    return { choices: [{ message: { content: "done" } }] };
  };
  const running = manager.createSession({ text: "first" });
  await started;
  await manager.startWorktreeSession(linked);
  assert.equal(internal.toolExecutor.projectRoot, linked);
  finish();
  await running;
  assert.deepEqual(observed, [source, source, source]);
});

test("global retention includes legacy source entries and worktree sessions launched from subdirectories", async (t) => {
  const { source, linked, home, open } = fixture(t);
  const nested = path.join(linked, "subdir");
  fs.mkdirSync(nested);
  const folder = path.join(home, ".deepcode", "projects", getProjectCode(source));
  fs.mkdirSync(folder, { recursive: true });
  const entries = Array.from({ length: 50 }, (_, i) => ({
    id: "old-" + i,
    updateTime: new Date(1000 * i).toISOString(),
    ...(i % 2 ? { worktreePath: linked } : {}),
  }));
  fs.writeFileSync(
    path.join(folder, "sessions-index.json"),
    JSON.stringify({ entries, version: 1, originalPath: source })
  );
  const manager = open(nested);
  const id = await manager.createSession({ text: "51" });
  const main = open(source);
  assert.equal(main.listSessions().length, 50);
  assert.equal(main.getSession("old-0"), null);
  assert.equal(main.getSession("old-2")?.worktreePath, source);
  assert.equal(main.getSession(id)?.worktreePath, linked);
  main.setActiveSessionId(id);
  assert.equal(main.getWorkingDirectory(), nested);
  main.setActiveSessionId(null);
  const next = await main.createSession({ text: "new from subdirectory" });
  assert.equal(manager.getSession(next)?.worktreePath, linked);
  assert.equal(manager.getSession(next)?.workingDirectory, nested);
});

test("a lower session limit is applied only on the next insertion across worktrees", async (t) => {
  const { source, linked, open } = fixture(t);
  const original = open(source);
  for (const text of ["one", "two", "three"]) await original.createSession({ text });

  const settings = { maxSessionEntries: 2 };
  const reopened = open(linked, settings);
  assert.equal(reopened.listSessions().length, 3);
  settings.maxSessionEntries = 1;
  assert.equal(reopened.listSessions().length, 3);
  const id = await reopened.createSession({ text: "four" });
  assert.deepEqual(
    original.listSessions().map((entry) => entry.id),
    [id]
  );
});

test("detached worktrees can be removed without deleting a branch", async (t) => {
  const { source, linked, open, git } = fixture(t);
  git(linked, "switch", "--detach");
  const manager = open(source);
  const target = (await manager.listWorktrees()).find((w) => w.path === linked);
  assert.equal(target?.branch, null);
  const { token } = await manager.prepareWorktreeDelete(linked);
  await manager.deleteWorktree(linked, token);
  assert.ok(git(source, "branch", "--list", "topic/a"));
  assert.equal(fs.existsSync(linked), false);
});

test("non-Git projects retain their own directory and failed creation leaves the current session intact", async (t) => {
  const { open, home } = fixture(t);
  const manager = open(home);
  const id = await manager.createSession({ text: "plain" });
  await assert.rejects(manager.listWorktrees());
  await assert.rejects(manager.startWorktreeSession());
  assert.equal(manager.getSourceRoot(), home);
  assert.equal(manager.getActiveSessionId(), id);
  assert.equal(manager.getWorkingDirectory(), home);
  assert.equal(fs.existsSync(path.join(home, ".agents")), false);
});
