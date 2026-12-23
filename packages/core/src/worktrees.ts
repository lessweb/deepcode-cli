import { execFile, execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

export type WorktreeEntry = {
  path: string;
  branch: string | null;
  source: boolean;
  current: boolean;
  locked: boolean;
  missing: boolean;
};

type Checkout = WorktreeEntry & { head: string };
const run = promisify(execFile);
const listArgs = ["worktree", "list", "--porcelain", "-z"];

function gitOptions(cwd: string) {
  const env = { ...process.env };
  // A parent process (e.g. a Git hook) may have explicitly selected a different checkout.
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) delete env[key];
  return { cwd, env, windowsHide: true, encoding: "utf8" as const, maxBuffer: 8 * 1024 * 1024 };
}

async function git(root: string, ...args: string[]) {
  return (await run("git", args, gitOptions(root))).stdout;
}

export function containsDirectory(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

function canonical(root: string) {
  try {
    return realpathSync.native(root);
  } catch {
    return path.resolve(root);
  }
}

function parseList(raw: string, workingDirectory: string): Checkout[] {
  const entries: Checkout[] = raw
    .split("\0\0")
    .filter(Boolean)
    .map((record, index) => {
      const fields = record.split("\0");
      if (!fields[0].startsWith("worktree ") || fields.includes("bare")) throw new Error("A Git checkout is required.");
      const root = path.normalize(fields[0].slice("worktree ".length));
      return {
        path: root,
        head: fields.find((field) => field.startsWith("HEAD "))?.slice(5) ?? "",
        branch:
          fields.find((field) => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length) ?? null,
        source: index === 0,
        current: false,
        locked: fields.some((field) => field === "locked" || field.startsWith("locked ")),
        missing: !existsSync(path.join(root, ".git")),
      };
    });
  const cwd = canonical(workingDirectory);
  const current = entries
    .filter((entry) => containsDirectory(entry.path, cwd))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (current && (current.path === cwd || existsSync(cwd))) current.current = true;
  return entries;
}

function discover(cwd: string) {
  try {
    const raw = execFileSync("git", listArgs, {
      ...gitOptions(cwd),
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    });
    return parseList(raw, cwd);
  } catch {
    return [];
  }
}

export function getSourceRoot(cwd: string): string {
  return discover(cwd)[0]?.path ?? cwd;
}

export class Worktrees {
  readonly source: string;
  private readonly checkouts = new Map<string, string>();
  readonly initialDirectory: string;
  private confirmation?: { token: string; root: string; snapshot: string };

  constructor(cwd: string) {
    const entries = discover(cwd);
    this.source = entries[0]?.path ?? cwd;
    this.initialDirectory = entries.length ? canonical(cwd) : cwd;
    this.checkouts.set(this.initialDirectory, entries.find((entry) => entry.current)?.path ?? this.initialDirectory);
  }

  checkoutFor(directory: string): string {
    const known = this.checkouts.get(directory);
    if (known) return known;
    if (existsSync(path.join(directory, ".git"))) return directory;
    const checkout = discover(directory).find((entry) => entry.current)?.path ?? directory;
    this.checkouts.set(directory, checkout);
    return checkout;
  }

  async list(cwd: string): Promise<Checkout[]> {
    const entries = parseList(await git(this.source, ...listArgs), cwd);
    if (entries[0]?.path !== this.source) throw new Error("The source checkout is unavailable.");
    return entries;
  }

  private async find(root: string) {
    const entries = await this.list(root);
    const entry = entries.find((item) => item.path === root);
    if (
      !entry ||
      entry.missing ||
      canonical(root) !== root ||
      parseList(await git(root, ...listArgs), root)[0]?.path !== this.source
    )
      throw new Error("This worktree is unavailable.");
    return entry;
  }

  async select(root: string): Promise<string> {
    return (await this.find(root)).path;
  }

  async add(cwd: string) {
    const entry = (await this.list(cwd)).find((tree) => tree.current);
    if (!entry || entry.missing || entry.path !== this.checkoutFor(cwd))
      throw new Error("This worktree is unavailable.");
    const base = (await git(entry.path, "rev-parse", "--verify", "HEAD^{commit}")).trim();
    const pool = path.join(this.source, ".agents", "worktrees");
    for (const dir of [path.dirname(pool), pool]) {
      let created = false;
      try {
        await mkdir(dir);
        created = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if (!(await lstat(dir)).isDirectory()) throw new Error("Invalid worktree directory: " + dir);
      if (created && dir === pool) await writeFile(path.join(pool, ".gitignore"), "*\n", { flag: "wx" });
    }
    for (let attempt = 0; attempt < 10; attempt++) {
      const name = "deepcode-" + randomBytes(4).toString("hex");
      const root = path.join(pool, name);
      if (statSync(root, { throwIfNoEntry: false }) || (await git(this.source, "branch", "--list", name)).trim())
        continue;
      await git(this.source, "worktree", "add", "-b", name, "--", root, base);
      return root;
    }
    throw new Error("Could not allocate a new worktree name.");
  }

  private async inspect(root: string) {
    const entry = await this.find(root);
    if (entry.source || containsDirectory(root, this.source)) throw new Error("The source checkout can’t be deleted.");
    if (entry.locked) throw new Error("This worktree is locked.");
    const [changes, commits] = await Promise.all([
      git(root, "status", "--porcelain", "--untracked-files=normal"),
      git(this.source, "rev-list", "--max-count=1", entry.head, "--not", "HEAD"),
    ]);
    return { entry, dirty: Boolean(changes), unmerged: Boolean(commits) };
  }

  async prepareDelete(root: string) {
    const snapshot = await this.inspect(root);
    const token = randomUUID();
    this.confirmation = { token, root, snapshot: JSON.stringify(snapshot) };
    return { token, dirty: snapshot.dirty, unmerged: snapshot.unmerged };
  }

  async remove(root: string, token: string, release: () => Promise<void>, removed: () => void) {
    const confirmation = this.confirmation;
    this.confirmation = undefined;
    if (!confirmation || confirmation.token !== token || confirmation.root !== root)
      throw new Error("Confirm deletion again.");
    await release();
    const snapshot = await this.inspect(root);
    if (confirmation.snapshot !== JSON.stringify(snapshot))
      throw new Error("The worktree changed. Confirm deletion again.");
    const { branch, head } = snapshot.entry;
    if (containsDirectory(root, canonical(process.cwd()))) process.chdir(this.source);
    await git(this.source, "worktree", "remove", "--force", "--", root);
    removed();
    if (!branch) return;
    try {
      const tip = await git(this.source, "rev-parse", "--verify", "refs/heads/" + branch);
      if (tip.trim() !== head) throw new Error("The branch changed.");
      await git(this.source, "branch", "-D", "--", branch);
    } catch (error) {
      throw new Error("Worktree removed, but could not delete branch " + branch + ". " + String(error));
    }
  }
}
