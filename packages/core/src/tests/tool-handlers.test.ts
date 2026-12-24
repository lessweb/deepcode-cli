import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { killProcessTree } from "../common/process-tree";
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { setTimeout as delay, setImmediate as nextTurn } from "node:timers/promises";
import type { BackgroundProcessCompletion, ProcessTimeoutControl, ToolExecutionContext } from "../tools/executor";
import { handleBashTool } from "../tools/bash-handler";
import { handleEditTool } from "../tools/edit-handler";
import { handleReadTool } from "../tools/read-handler";
import { handleSkillTool } from "../tools/skill-handler";
import { handleSubagentTool } from "../tools/subagent-handler";
import { handleUpdatePlanTool } from "../tools/update-plan-handler";
import { handleWriteTool } from "../tools/write-handler";
import {
  clearSessionState,
  getFileState,
  getFileVersion,
  getSnippet,
  rebuildSessionStateFromHistory,
} from "../common/state";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("Bash streams stdout and stderr before command completion", async () => {
  const workspace = createTempWorkspace();
  const chunks: string[] = [];
  let completed = false;

  const resultPromise = handleBashTool(
    {
      command: "printf 'first\\n'; sleep 1; printf 'second\\n'; printf 'err\\n' >&2",
    },
    createContext("bash-live-output", workspace, {
      onProcessStdout: (_pid, chunk) => {
        chunks.push(chunk);
      },
    })
  ).finally(() => {
    completed = true;
  });

  await waitFor(() => chunks.join("").includes("first"), 1500);

  assert.equal(completed, false);

  const result = await resultPromise;
  const streamedOutput = chunks.join("");
  assert.equal(result.ok, true);
  assert.match(streamedOutput, /first/);
  assert.match(streamedOutput, /second/);
  assert.match(streamedOutput, /err/);
});

test("Bash terminates commands that exceed the configured timeout", async () => {
  const workspace = createTempWorkspace();
  const exitedPids: Array<string | number> = [];

  const result = await handleBashTool(
    {
      command: "printf 'start\\n'; sleep 5; printf 'done\\n'",
    },
    createContext("bash-timeout", workspace, {
      bashTimeoutMs: 100,
      bashMinTimeoutMs: 1,
      onProcessExit: (pid) => {
        exitedPids.push(pid);
      },
    })
  );

  assert.equal(result.ok, false);
  assert.equal(result.error, "Command timed out.");
  assert.equal(result.metadata?.timedOut, true);
  assert.equal(result.metadata?.timeoutMs, 100);
  assert.doesNotMatch(result.output ?? "", /done/);
  assert.equal(exitedPids.length, 1);
});

test("Bash timeout control can extend the active command deadline", async () => {
  const workspace = createTempWorkspace();
  let timeoutControl: ProcessTimeoutControl | null = null;

  const result = await handleBashTool(
    {
      command: "sleep 0.2; printf 'done\\n'",
    },
    createContext("bash-timeout-extend", workspace, {
      bashTimeoutMs: 100,
      bashMinTimeoutMs: 1,
      onProcessTimeoutControl: (_pid, control) => {
        if (control) {
          timeoutControl = control;
          control.setTimeoutMs(1000);
        }
      },
    })
  );

  assert.ok(timeoutControl);
  assert.equal(result.ok, true);
  assert.match(result.output ?? "", /done/);
  assert.equal(result.metadata?.timedOut, false);
  assert.equal(result.metadata?.timeoutMs, 1000);
});

for (const stream of ["stdout", "stderr"]) {
  test(`Bash bounds draining when a descendant holds ${stream}`, { timeout: 8_000 }, async () => {
    const workspace = createTempWorkspace();
    const exits: Array<string | number> = [];
    const chunks: string[] = [];
    let pid: number | undefined;
    let control: ProcessTimeoutControl | undefined;
    let revoked = 0;
    const startedAt = Date.now();
    try {
      const result = await handleBashTool(
        { command: `sleep 30 ${stream === "stdout" ? "2>/dev/null" : ">/dev/null"} & printf 'hi\\n'` },
        createContext(`bash-held-${stream}`, workspace, {
          bashTimeoutMs: 1_000,
          bashMinTimeoutMs: 1,
          onProcessStart: (value) => {
            pid = value as number;
          },
          onProcessStdout: (_pid, chunk) => chunks.push(chunk),
          onProcessExit: (value) => exits.push(value),
          onProcessTimeoutControl: (_pid, value) => {
            if (value) control = value;
            else revoked++;
          },
        })
      );
      assert.ok(Date.now() - startedAt < 6_000);
      assert.equal(result.ok, true);
      assert.equal(result.metadata?.timedOut, false);
      assert.equal(result.metadata?.exitCode, 0);
      assert.match(result.output ?? "", /hi/);
      assert.match(result.output ?? "", /Output streams did not close/);
      assert.equal(exits.length, 1);
      assert.equal(revoked, 1);
      const info = control!.getInfo();
      assert.deepEqual(control!.setTimeoutMs(1), info);
      const count = chunks.length;
      await delay(50);
      assert.equal(chunks.length, count);
      assert.equal(exits.length, 1);
    } finally {
      if (pid) killProcessTree(pid, "SIGKILL");
    }
  });
}

test("Bash drains delayed output and preserves a failing shell exit", { timeout: 5_000 }, async () => {
  const result = await handleBashTool(
    { command: "(sleep 0.2; printf 'late-out'; printf 'late-err' >&2) & exit 7" },
    createContext("bash-drain-failure", createTempWorkspace())
  );
  assert.equal(result.ok, false);
  assert.equal(result.metadata?.exitCode, 7);
  assert.match(result.output ?? "", /late-out/);
  assert.match(result.output ?? "", /late-err/);
  assert.doesNotMatch(result.output ?? "", /Output streams did not close/);
});

for (const lateEvent of ["close", "exit", "none"]) {
  test(`Bash timeout stays failed with late event: ${lateEvent}`, async (t) => {
    const child = Object.assign(new EventEmitter(), {
      pid: 12345,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const spawnMock = t.mock.method(childProcess, "spawn", () => child);
    // Simulate an unsuccessful kill without touching any real process.
    const killMock = t.mock.method(process, "kill", () => {
      throw new Error("ESRCH");
    });
    const taskkillMock = t.mock.method(childProcess, "spawnSync", () => ({ status: 128 }));
    syncBuiltinESMExports();
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    let exits = 0;
    let revocations = 0;
    const chunks: string[] = [];
    try {
      let completed = false;
      const promise = handleBashTool(
        { command: "ignored" },
        createContext("bash-timeout-race", createTempWorkspace(), {
          bashTimeoutMs: 100,
          bashMinTimeoutMs: 1,
          onProcessExit: () => {
            exits++;
          },
          onProcessTimeoutControl: (_pid, control) => {
            if (!control) revocations++;
          },
          onProcessStdout: (_pid, chunk) => {
            chunks.push(chunk);
          },
        })
      ).then((value) => {
        completed = true;
        return value;
      });
      const captured = "before" + "x".repeat(35_000);
      child.stdout.write(captured);
      t.mock.timers.tick(100);
      assert.ok(killMock.mock.callCount() > 0);
      t.mock.timers.tick(1_500);
      if (lateEvent !== "none") child.emit("exit", 0, null);
      if (lateEvent === "close") child.emit("close", 0, null);
      t.mock.timers.tick(500);
      await nextTurn();
      assert.equal(completed, true, "late exit must not extend timeout grace");
      const result = await promise;
      assert.equal(result.ok, false);
      assert.equal(result.error, "Command timed out.");
      assert.equal(result.metadata?.timedOut, true);
      assert.equal(result.metadata?.exitCode, null);
      assert.equal(result.metadata?.signal, null);
      assert.match(result.output ?? "", /before/);
      assert.equal(result.metadata?.truncated, true);
      if (lateEvent !== "close") assert.match(result.output ?? "", /Output streams did not close/);
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
      child.stdout.emit("data", "after");
      t.mock.timers.tick(10_000);
      assert.equal(exits, 1);
      assert.equal(revocations, 1);
      assert.deepEqual(chunks, [captured]);
    } finally {
      spawnMock.mock.restore();
      killMock.mock.restore();
      taskkillMock.mock.restore();
      t.mock.timers.reset();
      syncBuiltinESMExports();
    }
  });
}

test("Bash strips the cwd marker when command output has no trailing newline", async () => {
  const workspace = createTempWorkspace();
  const result = await handleBashTool({ command: "printf 'x'" }, createContext("bash-no-trailing-newline", workspace));
  assert.equal(result.ok, true);
  assert.equal(result.output, "x");
  assert.doesNotMatch(result.output ?? "", /__DEEPCODE_PWD__/);
  assert.equal(fs.realpathSync.native(String(result.metadata?.cwd)), fs.realpathSync.native(workspace));

  const multiline = await handleBashTool(
    { command: "printf 'a\\nb'" },
    createContext("bash-no-newline-multi", workspace)
  );
  assert.equal(multiline.output, "a\nb");
});

test("Bash keeps trailing newline and cwd tracking for output that ends with a newline", async () => {
  const workspace = createTempWorkspace();
  const result = await handleBashTool({ command: "printf 'x\\n'" }, createContext("bash-trailing-newline", workspace));
  assert.equal(result.ok, true);
  assert.equal(result.output, "x\n");
  assert.equal(fs.realpathSync.native(String(result.metadata?.cwd)), fs.realpathSync.native(workspace));
});

test(
  "Bash does not expose the cwd marker in the command line of the shell",
  { skip: process.platform === "win32" },
  async () => {
    const workspace = createTempWorkspace();
    const subdir = path.join(workspace, "sub");
    fs.mkdirSync(subdir);
    await handleBashTool({ command: "cd sub" }, createContext("bash-marker-argv", workspace));

    // The command prints the shell's own command line and exits before the real marker is written.
    const result = await handleBashTool(
      { command: "ps -o args= -p $$; exit 3" },
      createContext("bash-marker-argv", workspace)
    );
    assert.equal(result.ok, false);
    assert.match(result.output ?? "", /exit \$__DEEPCODE_STATUS__/);

    const next = await handleBashTool({ command: "pwd" }, createContext("bash-marker-argv", workspace));
    assert.equal(fs.realpathSync.native((next.output ?? "").trim()), fs.realpathSync.native(subdir));
  }
);

for (const replacement of ["deleted", "file"]) {
  test(`Bash falls back when cached cwd is ${replacement}`, async () => {
    const workspace = createTempWorkspace();
    const subdir = path.join(workspace, "child");
    fs.mkdirSync(subdir);
    const context = createContext(`bash-cwd-${replacement}`, workspace);
    // Native realpath also expands Windows 8.3 aliases (RUNNER~1 vs runneradmin).
    const changed = await handleBashTool({ command: "cd child" }, context);
    assert.equal(changed.ok, true);
    assert.equal(fs.realpathSync.native(String(changed.metadata?.cwd)), fs.realpathSync.native(subdir));
    const retained = await handleBashTool({ command: "pwd" }, context);
    assert.equal(fs.realpathSync.native(String(retained.metadata?.startCwd)), fs.realpathSync.native(subdir));
    fs.rmdirSync(subdir);
    if (replacement === "file") fs.writeFileSync(subdir, "not a directory");
    const result = await handleBashTool({ command: "pwd" }, context);
    assert.equal(result.ok, true);
    assert.equal(fs.realpathSync.native(String(result.metadata?.startCwd)), fs.realpathSync.native(workspace));
  });
}

test(
  "Bash preserves Git Bash virtual mount cwd as a native Windows directory",
  { skip: process.platform !== "win32" },
  async () => {
    const context = createContext("bash-virtual-cwd", createTempWorkspace());
    const changed = await handleBashTool({ command: "cd /tmp && pwd -W" }, context);
    assert.equal(changed.ok, true);
    const nativeCwd = String(changed.metadata?.cwd);
    assert.equal(path.isAbsolute(nativeCwd), true);
    assert.equal(fs.statSync(nativeCwd).isDirectory(), true);
    assert.equal(fs.realpathSync.native(nativeCwd), fs.realpathSync.native((changed.output ?? "").trim()));

    const retained = await handleBashTool({ command: "pwd -W" }, context);
    assert.equal(retained.ok, true);
    assert.equal(fs.realpathSync.native(String(retained.metadata?.startCwd)), fs.realpathSync.native(nativeCwd));
    assert.equal(fs.realpathSync.native((retained.output ?? "").trim()), fs.realpathSync.native(nativeCwd));
  }
);

test("Bash reports an invalid project root as a spawn failure", { timeout: 3_000 }, async () => {
  const root = path.join(createTempWorkspace(), "missing");
  const result = await handleBashTool({ command: "pwd" }, createContext("bash-invalid-root", root));
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /ENOENT/);
  assert.equal(result.metadata?.timedOut, false);
});

test("Bash can run commands in the background and report completion output", async () => {
  const workspace = createTempWorkspace();
  let completion: BackgroundProcessCompletion | null = null;
  const starts: Array<string | number> = [];
  const exits: Array<string | number> = [];
  const startedAt = Date.now();

  const result = await handleBashTool(
    {
      command: "printf 'start\\n'; sleep 0.2; printf 'done\\n'",
      run_in_background: true,
    },
    createContext("bash-background", workspace, {
      bashTimeoutMs: 10,
      bashMinTimeoutMs: 1,
      onProcessStart: (pid) => starts.push(pid),
      onProcessExit: (pid) => exits.push(pid),
      onBackgroundProcessComplete: (event) => {
        completion = event;
      },
    })
  );

  assert.equal(result.ok, true);
  assert.equal(result.metadata?.runInBackground, true);
  assert.equal(typeof result.metadata?.backgroundTaskId, "string");
  assert.equal(typeof result.metadata?.outputPath, "string");
  assert.equal(typeof result.metadata?.processId, "number");
  const stopCommand =
    process.platform === "win32"
      ? `cmd.exe /c "taskkill /PID ${result.metadata.processId} /T /F"`
      : `kill -- -${result.metadata.processId}`;
  assert.equal(result.metadata?.stopCommand, stopCommand);
  assert.match(result.output ?? "", /Stop it with:/);
  assert.ok(Date.now() - startedAt < 500);
  assert.equal(starts.length, 1);

  await waitFor(() => completion !== null, 2000);

  assert.ok(completion);
  const done = completion as BackgroundProcessCompletion;
  assert.equal(done.ok, true);
  assert.equal(done.exitCode, 0);
  assert.equal(exits.length, 1);
  const outputPath = done.outputPath;
  const output = fs.readFileSync(outputPath, "utf8");
  assert.match(output, /start/);
  assert.match(output, /done/);
  assert.doesNotMatch(output, /__DEEPCODE_PWD__/);
});

test("Bash background completion reports failed exit codes", async () => {
  const workspace = createTempWorkspace();
  let completion: BackgroundProcessCompletion | null = null;

  const result = await handleBashTool(
    {
      command: "printf 'bad\\n'; exit 7",
      run_in_background: true,
    },
    createContext("bash-background-failure", workspace, {
      onBackgroundProcessComplete: (event) => {
        completion = event;
      },
    })
  );

  assert.equal(result.ok, true);
  await waitFor(() => completion !== null, 2000);

  assert.ok(completion);
  const done = completion as BackgroundProcessCompletion;
  assert.equal(done.ok, false);
  assert.equal(done.exitCode, 7);
  assert.match(done.error ?? "", /exit code 7/);
  const output = fs.readFileSync(done.outputPath, "utf8");
  assert.match(output, /bad/);
});

test("Bash removes a trailing ampersand when run_in_background is true", async () => {
  const workspace = createTempWorkspace();
  let startedCommand = "";
  let completion: BackgroundProcessCompletion | null = null;

  const result = await handleBashTool(
    {
      command: "printf 'trimmed\\n' &",
      run_in_background: true,
    },
    createContext("bash-background-trailing-ampersand", workspace, {
      onProcessStart: (_pid, command) => {
        startedCommand = command;
      },
      onBackgroundProcessComplete: (event) => {
        completion = event;
      },
    })
  );

  assert.equal(result.ok, true);
  assert.equal(startedCommand, "printf 'trimmed\\n'");

  await waitFor(() => completion !== null, 2000);

  assert.ok(completion);
  const done = completion as BackgroundProcessCompletion;
  assert.equal(done.command, "printf 'trimmed\\n'");
  assert.equal(done.ok, true);
  assert.equal(fs.readFileSync(done.outputPath, "utf8"), "trimmed\n");
});

test("UpdatePlan accepts a markdown task list string", async () => {
  const workspace = createTempWorkspace();
  const plan = ["## Task List", "", "- [>] Inspect current behavior", "- [ ] Implement UpdatePlan"].join("\n");

  const result = await handleUpdatePlanTool({ plan }, createContext("update-plan", workspace));

  assert.equal(result.ok, true);
  assert.equal(result.name, "UpdatePlan");
  assert.equal(result.output, "Plan updated.");
  assert.equal(result.metadata?.plan, plan);
});

test("UpdatePlan rejects non-string plan payloads", async () => {
  const workspace = createTempWorkspace();

  const result = await handleUpdatePlanTool(
    { plan: [{ step: "Inspect current behavior", status: "in_progress" }] },
    createContext("update-plan-invalid", workspace)
  );

  assert.equal(result.ok, false);
  assert.equal(result.name, "UpdatePlan");
  assert.match(result.error ?? "", /InputValidationError/);
});

test("Skill delegates loading through the onLoadSkill hook", async () => {
  const workspace = createTempWorkspace();
  const loaded: string[] = [];

  const result = await handleSkillTool(
    { name: "skill-writer" },
    createContext("skill-load", workspace, {
      onLoadSkill: async (skillName) => {
        loaded.push(skillName);
        return { ok: true, name: "skill", output: `Loaded skill: ${skillName}.` };
      },
    })
  );

  assert.equal(result.ok, true);
  assert.equal(result.name, "skill");
  assert.equal(result.output, "Loaded skill: skill-writer.");
  assert.deepEqual(loaded, ["skill-writer"]);
});

test("Skill rejects empty names and reports missing hooks", async () => {
  const workspace = createTempWorkspace();

  const invalid = await handleSkillTool({ name: "  " }, createContext("skill-invalid", workspace));
  assert.equal(invalid.ok, false);
  assert.match(invalid.error ?? "", /InputValidationError/);

  const missingHook = await handleSkillTool({ name: "skill-writer" }, createContext("skill-no-hook", workspace));
  assert.equal(missingHook.ok, false);
  assert.match(missingHook.error ?? "", /Skill loading is not available in this context/);
});

test("Subagent delegates the full prompt and returns the child link", async () => {
  const child = { sessionId: "child", name: "ci-review", toolCallId: "test-tool-call", runId: "first" };
  const task = { name: child.name, description: "Review CI", prompt: "Check this YAML:\n  test: true\n" };
  const context = createContext("parent", process.cwd(), {
    onSpawnSubagent: (toolCallId, input) => {
      assert.equal(toolCallId, child.toolCallId);
      assert.deepEqual(input, task);
      return child;
    },
  });
  const result = await handleSubagentTool({ ...task, description: " Review CI " }, context);
  assert.deepEqual(result, {
    ok: true,
    name: "subagent",
    output: "started subagent ci-review",
    metadata: { subagent: child },
  });
});

test("Subagent rejects invalid input before delegation and reports a missing hook", async () => {
  const task = { description: "Review CI", prompt: "Check the CI config." };
  const context = createContext("parent", process.cwd(), {
    onSpawnSubagent: () => assert.fail("unexpected start"),
  });
  for (const name of ["lead", "-head", "BAD", "a/b", "x".repeat(33)]) {
    const result = await handleSubagentTool({ ...task, name }, context);
    assert.match(result.error ?? "", /Invalid subagent name/);
  }
  for (const args of [{}, { ...task, description: " " }, { ...task, prompt: "\n" }, { ...task, extra: true }]) {
    const result = await handleSubagentTool(args, context);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /InputValidationError/);
  }
  const missingHook = await handleSubagentTool(task, createContext("parent", process.cwd()));
  assert.equal(missingHook.ok, false);
  assert.match(missingHook.error ?? "", /Subagent delegation is unavailable/);
});

test("Read returns snippet metadata and Edit can scope replacements by snippet_id", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "sample.txt");
  fs.writeFileSync(filePath, ["alpha", "target = 1", "omega", "beta", "target = 1", "done"].join("\n"), "utf8");

  const sessionId = "snippet-scope";
  const readResult = await handleReadTool(
    { file_path: filePath, offset: 4, limit: 2 },
    createContext(sessionId, workspace)
  );

  assert.equal(readResult.ok, true);
  const snippet = (readResult.metadata?.snippet ?? null) as { id: string; startLine: number; endLine: number } | null;
  assert.ok(snippet);
  assert.equal(snippet?.startLine, 4);
  assert.equal(snippet?.endLine, 5);

  const editResult = await handleEditTool(
    {
      snippet_id: snippet?.id,
      old_string: "target = 1",
      new_string: "target = 2",
    },
    createContext(sessionId, workspace)
  );

  assert.equal(editResult.ok, true);
  assert.equal(editResult.metadata?.file_path, filePath);
  assert.equal(editResult.metadata?.read_scope_type, "snippet");
  assert.equal(editResult.metadata?.cache_refreshed, true);
  assert.equal(editResult.metadata?.line_endings, "LF");
  assert.match(String(editResult.metadata?.diff_preview ?? ""), /\+target = 2/);
  assert.deepEqual(editResult.metadata?.diff_details, {
    added: 1,
    removed: 1,
    lines: [
      { kind: "context", content: "beta", lineNumber: 4 },
      { kind: "removed", content: "target = 1", lineNumber: 5 },
      { kind: "added", content: "target = 2", lineNumber: 5 },
      { kind: "context", content: "done", lineNumber: 6 },
    ],
  });
  assert.equal(
    fs.readFileSync(filePath, "utf8"),
    ["alpha", "target = 1", "omega", "beta", "target = 2", "done"].join("\n")
  );
});

test("Read returns full-file snippet ids with a semantic prefix", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "full.txt");
  fs.writeFileSync(filePath, "alpha\nbeta\n", "utf8");

  const firstSnippet = await readSnippet(filePath, "full-file-snippet", workspace);
  const secondSnippet = await readSnippet(filePath, "full-file-snippet", workspace);

  assert.equal(firstSnippet.id, "full_file_0");
  assert.equal(secondSnippet.id, "full_file_1");
});

test("Edit returns candidate match snippets when old_string is not unique", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "duplicate.txt");
  fs.writeFileSync(filePath, ["city", "city", "salary"].join("\n"), "utf8");

  const sessionId = "candidate-matches";
  const snippet = await readSnippet(filePath, sessionId, workspace);

  const editResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: "city",
      new_string: "location",
    },
    createContext(sessionId, workspace)
  );

  assert.equal(editResult.ok, false);
  assert.equal(editResult.error, "old_string is not unique; use snippet_id, replace_all, or provide more context.");
  const candidates = (editResult.metadata?.candidates ?? []) as Array<{
    snippet_id: string;
    start_line: number;
    end_line: number;
    preview: string;
  }>;
  assert.equal(candidates.length, 2);
  assert.ok(candidates[0]?.snippet_id);
  assert.equal(candidates[0]?.start_line, 1);
  assert.match(candidates[0]?.preview ?? "", /city/);
});

test("Edit reports missing old_string without closest-match metadata when no LLM is configured", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "closest.ts");
  fs.writeFileSync(
    filePath,
    [
      "const before = true;",
      "function computeSubtotal(value: number) {",
      "  return value;",
      "}",
      "const after = true;",
    ].join("\n"),
    "utf8"
  );

  const sessionId = "closest-match-context";
  const fullSnippet = await readSnippet(filePath, sessionId, workspace);

  const closeResult = await handleEditTool(
    {
      snippet_id: fullSnippet.id,
      old_string: "function computeTotal(value: number) {",
      new_string: "function computeTotal(input: number) {",
    },
    createContext(sessionId, workspace)
  );

  assert.equal(closeResult.ok, false);
  assert.equal(closeResult.error, "old_string not found in file.");
  assert.equal(closeResult.metadata?.closest_match, undefined);

  const lowResult = await handleEditTool(
    {
      snippet_id: fullSnippet.id,
      old_string: 'query: string = Field(description="search query")',
      new_string: "query: string",
    },
    createContext(sessionId, workspace)
  );

  assert.equal(lowResult.ok, false);
  assert.equal(lowResult.error, "old_string not found in file.");
  assert.equal(lowResult.metadata?.closest_match, undefined);

  const partialRead = await handleReadTool(
    { file_path: filePath, offset: 2, limit: 2 },
    createContext(sessionId, workspace)
  );
  const snippet = (partialRead.metadata?.snippet ?? null) as { id: string } | null;
  assert.ok(snippet);

  const scopedCloseResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: "function computeTotal(value: number) {",
      new_string: "function computeTotal(input: number) {",
    },
    createContext(sessionId, workspace)
  );

  assert.equal(scopedCloseResult.ok, false);
  assert.equal(scopedCloseResult.error, "old_string not found in file.");
  assert.equal(scopedCloseResult.metadata?.closest_match, undefined);
});

test("Edit appends an LLM diagnosis when old_string is not found", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "diagnose.ts");
  fs.writeFileSync(
    filePath,
    [
      "const beforeOne = true;",
      "const beforeTwo = true;",
      "function computeSubtotal(value: number) {",
      "  return value;",
      "}",
      "const afterOne = true;",
      "const afterTwo = true;",
      "const afterThree = true;",
    ].join("\n"),
    "utf8"
  );

  const sessionId = "llm-not-found-diagnosis";
  const readResult = await handleReadTool(
    { file_path: filePath, offset: 3, limit: 2 },
    createContext(sessionId, workspace)
  );
  const snippet = (readResult.metadata?.snippet ?? null) as { id: string } | null;
  assert.ok(snippet);

  let llmCalls = 0;
  let llmRequest: Record<string, unknown> | undefined;
  let prompt = "";
  const editResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: "function computeTotal(value: number) {\n  return value;",
      new_string: "function computeTotal(input: number) {\n  return input;",
    },
    createContext(sessionId, workspace, {
      createOpenAIClient: () => ({
        client: {
          chat: {
            completions: {
              create: async (request: { messages?: Array<{ content?: string }> }) => {
                llmCalls += 1;
                llmRequest = request;
                prompt = String(request.messages?.[1]?.content ?? "");
                return {
                  choices: [
                    {
                      message: {
                        content:
                          "<response><reason><![CDATA[The requested function name is computeTotal, but the snippet contains computeSubtotal.]]></reason></response>",
                      },
                    },
                  ],
                };
              },
            },
          },
        } as any,
        model: "test-model",
        thinkingEnabled: true,
        reasoningEffort: "max",
      }),
    })
  );

  assert.equal(editResult.ok, false);
  assert.equal(llmCalls, 1);
  assert.deepEqual(llmRequest?.thinking, { type: "enabled" });
  assert.equal(llmRequest?.reasoning_effort, "max");
  assert.equal("extra_body" in llmRequest!, false);
  assert.equal(
    editResult.error,
    "old_string not found in file. The requested function name is computeTotal, but the snippet contains computeSubtotal."
  );
  assert.equal(editResult.metadata?.closest_match, undefined);
  assert.match(prompt, /<content_before_snippet><!\[CDATA\[const beforeOne = true;\nconst beforeTwo = true;\]\]>/);
  assert.match(prompt, /<snippet_text><!\[CDATA\[function computeSubtotal\(value: number\) \{\n {2}return value;\n/);
  assert.match(prompt, /<content_after_snippet><!\[CDATA\[\}\nconst afterOne = true;\]\]>/);
  assert.doesNotMatch(prompt, /const afterTwo = true/);
});

test("Edit keeps the base not-found error when the LLM diagnosis is unavailable", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "invalid-diagnosis.ts");
  fs.writeFileSync(filePath, "const existing = true;\n", "utf8");

  const sessionId = "invalid-llm-not-found-diagnosis";
  const snippet = await readSnippet(filePath, sessionId, workspace);

  const editResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: "const missing = true;",
      new_string: "const missing = false;",
    },
    createContext(sessionId, workspace, {
      createOpenAIClient: () => ({
        client: {
          chat: {
            completions: {
              create: async () => ({
                choices: [{ message: { content: "<response></response>" } }],
              }),
            },
          },
        } as any,
        model: "test-model",
        thinkingEnabled: false,
      }),
    })
  );

  assert.equal(editResult.ok, false);
  assert.equal(editResult.error, "old_string not found in file.");
  assert.equal(editResult.metadata?.closest_match, undefined);
});

test("Edit allows outdated snippet matches but reports outdated snippet when no match is found", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "snippet-outdated.txt");
  fs.writeFileSync(filePath, ["alpha = 1", "beta = 1", "gamma = 1"].join("\n"), "utf8");

  const sessionId = "outdated-snippet-miss";
  const readResult = await handleReadTool({ file_path: filePath }, createContext(sessionId, workspace));
  const snippet = (readResult.metadata?.snippet ?? null) as { id: string } | null;
  assert.ok(snippet);

  const firstEdit = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: "alpha = 1",
      new_string: "alpha = 2",
    },
    createContext(sessionId, workspace)
  );
  assert.equal(firstEdit.ok, true);

  const secondEdit = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: "beta = 1",
      new_string: "beta = 2",
    },
    createContext(sessionId, workspace)
  );
  assert.equal(secondEdit.ok, true);
  assert.equal(fs.readFileSync(filePath, "utf8"), ["alpha = 2", "beta = 2", "gamma = 1"].join("\n"));

  const missingEdit = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: "delta = 1",
      new_string: "delta = 2",
    },
    createContext(sessionId, workspace)
  );

  assert.equal(missingEdit.ok, false);
  assert.equal(
    missingEdit.error,
    "old_string was not found in this snippet scope. The file has changed since this snippet was created. Read the file again before editing."
  );
  const outdatedScope = (missingEdit.metadata?.scope ?? {}) as { snippet_id?: string };
  assert.equal(outdatedScope.snippet_id, snippet.id);

  const freshRead = await handleReadTool({ file_path: filePath }, createContext(sessionId, workspace));
  const freshSnippet = (freshRead.metadata?.snippet ?? null) as { id: string } | null;
  assert.ok(freshSnippet);

  const freshMissingEdit = await handleEditTool(
    {
      snippet_id: freshSnippet.id,
      old_string: "delta = 1",
      new_string: "delta = 2",
    },
    createContext(sessionId, workspace)
  );

  assert.equal(freshMissingEdit.ok, false);
  assert.equal(freshMissingEdit.error, "old_string not found in file.");
});

test("Edit reports outdated snippet when a later Write changes the file and snippet matching fails", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "write-outdated.txt");
  fs.writeFileSync(filePath, ["alpha = 1", "beta = 1"].join("\n"), "utf8");

  const sessionId = "write-outdated-snippet";
  const readResult = await handleReadTool({ file_path: filePath }, createContext(sessionId, workspace));
  const snippet = (readResult.metadata?.snippet ?? null) as { id: string } | null;
  assert.ok(snippet);

  const writeResult = await handleWriteTool(
    {
      file_path: filePath,
      content: ["alpha = 2", "gamma = 2"].join("\n"),
    },
    createContext(sessionId, workspace)
  );

  assert.equal(writeResult.ok, true);

  const editResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: "beta = 1",
      new_string: "beta = 2",
    },
    createContext(sessionId, workspace)
  );

  assert.equal(editResult.ok, false);
  assert.equal(
    editResult.error,
    "old_string was not found in this snippet scope. The file has changed since this snippet was created. Read the file again before editing."
  );
});

test("replace_all requires expected_occurrences for broad short-fragment replacements", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "openapi.yaml");
  const fragment = "        schema:\n          type: string";
  fs.writeFileSync(filePath, [fragment, fragment, fragment].join("\n---\n"), "utf8");

  const sessionId = "replace-all-guard";
  const snippet = await readSnippet(filePath, sessionId, workspace);

  const blockedResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: fragment,
      new_string: "        schema:\n          type: array",
      replace_all: true,
    },
    createContext(sessionId, workspace)
  );

  assert.equal(blockedResult.ok, false);
  assert.match(blockedResult.error ?? "", /provide expected_occurrences to confirm this broader replacement/);

  const allowedResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: fragment,
      new_string: "        schema:\n          type: array",
      replace_all: true,
      expected_occurrences: 3,
    },
    createContext(sessionId, workspace)
  );

  assert.equal(allowedResult.ok, true);
  assert.equal(
    fs.readFileSync(filePath, "utf8"),
    [
      "        schema:\n          type: array",
      "        schema:\n          type: array",
      "        schema:\n          type: array",
    ].join("\n---\n")
  );
});

test("Edit accepts a unique loose-escape match when only escaping differs", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "query.py");
  fs.writeFileSync(filePath, "params['city_json'] = f'\"{city}\"'\n", "utf8");

  const sessionId = "closest-match";
  const snippet = await readSnippet(filePath, sessionId, workspace);

  const editResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: "params['city_json'] = f'\\\\\"{city}\\\\\"'",
      new_string: "params['city_json'] = city",
    },
    createContext(sessionId, workspace, {
      createOpenAIClient: () => ({
        client: {
          chat: {
            completions: {
              create: async (request: { messages?: Array<{ content?: string }> }) => {
                assert.match(String(request.messages?.[0]?.content ?? ""), /the only problem is escaping/);
                return {
                  choices: [
                    {
                      message: {
                        content:
                          "<response>" +
                          "<corrected_old_string><![CDATA[params['city_json'] = f'\"{city}\"']]></corrected_old_string>" +
                          "<corrected_new_string><![CDATA[params['city_json'] = city]]></corrected_new_string>" +
                          "</response>",
                      },
                    },
                  ],
                };
              },
            },
          },
        } as any,
        model: "test-model",
        thinkingEnabled: false,
      }),
    })
  );

  assert.equal(editResult.ok, true);
  assert.equal(editResult.metadata?.matched_via, "llm_escape_correction");
  assert.equal(fs.readFileSync(filePath, "utf8"), "params['city_json'] = city\n");
});

test("Edit accepts a unique loose-escape match for over-escaped unicode sequences", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "keys.ts");
  fs.writeFileSync(filePath, 'const sequence = "\\u001B[13;2~";\n', "utf8");

  const sessionId = "unicode-loose-escape";
  const snippet = await readSnippet(filePath, sessionId, workspace);

  let llmCalls = 0;
  const editResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: 'const sequence = "\\\\u001B[13;2~";',
      new_string: 'const sequence = "\\\\u001B[13;130u";',
    },
    createContext(sessionId, workspace, {
      createOpenAIClient: () => ({
        client: {
          chat: {
            completions: {
              create: async (request: { messages?: Array<{ content?: string }> }) => {
                llmCalls += 1;
                assert.match(String(request.messages?.[1]?.content ?? ""), /<matched_text><!\[CDATA\[/);
                return {
                  choices: [
                    {
                      message: {
                        content:
                          "<response>" +
                          '<corrected_old_string><![CDATA[const sequence = "\\u001B[13;2~";]]></corrected_old_string>' +
                          '<corrected_new_string><![CDATA[const sequence = "\\u001B[13;130u";]]></corrected_new_string>' +
                          "</response>",
                      },
                    },
                  ],
                };
              },
            },
          },
        } as any,
        model: "test-model",
        thinkingEnabled: false,
      }),
    })
  );

  assert.equal(editResult.ok, true);
  assert.equal(llmCalls, 1);
  assert.equal(editResult.metadata?.matched_via, "llm_escape_correction");
  assert.equal(fs.readFileSync(filePath, "utf8"), 'const sequence = "\\u001B[13;130u";\n');
});

test("Edit uses LLM correction when straight and curly quotation marks differ", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "output_cn.md");
  const original =
    "标签必须独占一行。计划通常含标题、摘要、接口变化、测试场景和已选择的假设。" +
    "模板禁止要求用户“是否继续”，因为 TUI 负责提供实施确认。\n";
  fs.writeFileSync(filePath, original, "utf8");

  const sessionId = "quotation-mark-correction";
  const snippet = await readSnippet(filePath, sessionId, workspace);
  let llmCalls = 0;
  let llmRequest: Record<string, unknown> | undefined;
  const editResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string:
        "标签必须独占一行。计划通常含标题、摘要、接口变化、测试场景和已选择的假设。" +
        '模板禁止要求用户"是否继续"，因为 TUI 负责提供实施确认。',
      new_string:
        "标签应该独占一行。计划通常含标题、摘要、接口变化、测试场景和已选择的假设。" +
        '模板禁止要求用户"是否继续"，因为 TUI 负责提供实施确认。',
    },
    createContext(sessionId, workspace, {
      createOpenAIClient: () => ({
        client: {
          chat: {
            completions: {
              create: async (request: { messages?: Array<{ content?: string }> }) => {
                llmCalls += 1;
                llmRequest = request;
                assert.match(String(request.messages?.[0]?.content ?? ""), /the only problem is quotation mark/);
                return {
                  choices: [
                    {
                      message: {
                        content:
                          "<response>" +
                          "<corrected_old_string><![CDATA[" +
                          original.trim() +
                          "]]></corrected_old_string>" +
                          "<corrected_new_string><![CDATA[" +
                          "标签应该独占一行。计划通常含标题、摘要、接口变化、测试场景和已选择的假设。" +
                          "模板禁止要求用户“是否继续”，因为 TUI 负责提供实施确认。" +
                          "]]></corrected_new_string>" +
                          "</response>",
                      },
                    },
                  ],
                };
              },
            },
          },
        } as any,
        model: "test-model",
        thinkingEnabled: true,
        reasoningEffort: "max",
      }),
    })
  );

  assert.equal(editResult.ok, true);
  assert.equal(llmCalls, 1);
  assert.deepEqual(llmRequest?.thinking, { type: "enabled" });
  assert.equal(llmRequest?.reasoning_effort, "max");
  assert.equal("extra_body" in llmRequest!, false);
  assert.equal(editResult.metadata?.matched_via, "llm_escape_correction");
  assert.equal(
    fs.readFileSync(filePath, "utf8"),
    "标签应该独占一行。计划通常含标题、摘要、接口变化、测试场景和已选择的假设。" +
      "模板禁止要求用户“是否继续”，因为 TUI 负责提供实施确认。\n"
  );
});

test("Edit describes combined escaping and quotation mark corrections", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "quotes.ts");
  fs.writeFileSync(filePath, "const label = “old”;\n", "utf8");

  const sessionId = "escaping-and-quotation-mark-correction";
  const snippet = await readSnippet(filePath, sessionId, workspace);
  const editResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: 'const label = \\\\"old\\\\";',
      new_string: 'const label = \\\\"new\\\\";',
    },
    createContext(sessionId, workspace, {
      createOpenAIClient: () => ({
        client: {
          chat: {
            completions: {
              create: async (request: { messages?: Array<{ content?: string }> }) => {
                assert.match(
                  String(request.messages?.[0]?.content ?? ""),
                  /the problems are escaping and quotation mark/
                );
                return {
                  choices: [
                    {
                      message: {
                        content:
                          "<response>" +
                          "<corrected_old_string><![CDATA[const label = “old”;]]></corrected_old_string>" +
                          "<corrected_new_string><![CDATA[const label = “new”;]]></corrected_new_string>" +
                          "</response>",
                      },
                    },
                  ],
                };
              },
            },
          },
        } as any,
        model: "test-model",
        thinkingEnabled: false,
      }),
    })
  );

  assert.equal(editResult.ok, true);
  assert.equal(editResult.metadata?.matched_via, "llm_escape_correction");
  assert.equal(fs.readFileSync(filePath, "utf8"), "const label = “new”;\n");
});

test("Edit rejects corrected new_string unless corrected old_string exactly matches", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "quotes.md");
  const original = "模板禁止要求用户“是否继续”。\n";
  fs.writeFileSync(filePath, original, "utf8");

  const sessionId = "inexact-corrected-old-string";
  const snippet = await readSnippet(filePath, sessionId, workspace);
  let llmCalls = 0;
  const editResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: '模板禁止要求用户"是否继续"。',
      new_string: '模板允许要求用户"是否继续"。',
    },
    createContext(sessionId, workspace, {
      createOpenAIClient: () => ({
        client: {
          chat: {
            completions: {
              create: async () => {
                llmCalls += 1;
                if (llmCalls === 1) {
                  return {
                    choices: [
                      {
                        message: {
                          content:
                            "<response>" +
                            '<corrected_old_string><![CDATA[模板禁止要求用户"是否继续"。]]></corrected_old_string>' +
                            '<corrected_new_string><![CDATA[模板允许要求用户"是否继续"。]]></corrected_new_string>' +
                            "</response>",
                        },
                      },
                    ],
                  };
                }
                return { choices: [{ message: { content: "<response></response>" } }] };
              },
            },
          },
        } as any,
        model: "test-model",
        thinkingEnabled: false,
      }),
    })
  );

  assert.equal(editResult.ok, false);
  assert.equal(editResult.error, "old_string not found in file.");
  assert.equal(llmCalls, 2);
  assert.equal(fs.readFileSync(filePath, "utf8"), original);
});

test("Edit does not use a loose match when LLM correction is unavailable", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "quotes.md");
  const original = "模板禁止要求用户“是否继续”。\n";
  fs.writeFileSync(filePath, original, "utf8");

  const sessionId = "unavailable-quotation-mark-correction";
  const snippet = await readSnippet(filePath, sessionId, workspace);
  const editResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: '模板禁止要求用户"是否继续"。',
      new_string: '模板允许要求用户"是否继续"。',
    },
    createContext(sessionId, workspace)
  );

  assert.equal(editResult.ok, false);
  assert.equal(editResult.error, "old_string not found in file.");
  assert.equal(fs.readFileSync(filePath, "utf8"), original);
});

test("Edit strips accidental read-result tabs after newlines when that creates a unique match", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "tabs.ts");
  fs.writeFileSync(filePath, ["function demo() {", "  return 1;", "}"].join("\n") + "\n", "utf8");

  const sessionId = "line-leading-tab-correction";
  const snippet = await readSnippet(filePath, sessionId, workspace);

  const editResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: "function demo() {\n\t  return 1;\n\t}",
      new_string: "function demo() {\n\t  return 2;\n\t}",
    },
    createContext(sessionId, workspace)
  );

  assert.equal(editResult.ok, true);
  assert.equal(editResult.metadata?.matched_via, "line_leading_tab_correction");
  assert.equal(fs.readFileSync(filePath, "utf8"), ["function demo() {", "  return 2;", "}"].join("\n") + "\n");
});

test("Write repairs JSON object content for .json files", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "package.json");

  const writeResult = await handleWriteTool(
    {
      file_path: filePath,
      content: {
        name: "demo",
        private: true,
      } as unknown as string,
    },
    createContext("write-json-object", workspace)
  );

  assert.equal(writeResult.ok, true);
  assert.equal(writeResult.metadata?.type, "create");
  assert.equal(writeResult.metadata?.file_path, filePath);
  assert.equal(writeResult.metadata?.cache_refreshed, true);
  assert.equal(writeResult.metadata?.line_endings, os.EOL === "\r\n" ? "CRLF" : "LF");
  assert.equal(writeResult.metadata?.input_repaired, true);
  assert.match(String(writeResult.metadata?.diff_preview ?? ""), /\+\s*"name": "demo"|^\+\{/m);
  assert.equal(fs.readFileSync(filePath, "utf8"), ["{", '  "name": "demo",', '  "private": true', "}"].join(os.EOL));
});

for (const content of ["alpha\nbeta", "alpha\nbeta\n", ""]) {
  test(`Write returns a full-file snippet usable by Edit for ${JSON.stringify(content)}`, async () => {
    const workspace = createTempWorkspace();
    const filePath = path.join(workspace, "note.txt");
    const sessionId = `write-snippet-${JSON.stringify(content)}`;
    const context = createContext(sessionId, workspace);
    const writeResult = await handleWriteTool({ file_path: filePath, content }, context);

    assert.equal(writeResult.ok, true);
    const snippet = writeResult.metadata?.snippet as { id: string };
    assert.ok(snippet?.id);
    assert.deepEqual(snippet, {
      id: snippet.id,
      filePath,
      startLine: 1,
      endLine: content.split("\n").length,
    });
    assert.equal(getSnippet(sessionId, snippet.id)?.scopeType, "full");
    assert.equal(getSnippet(sessionId, snippet.id)?.fileVersion, getFileVersion(sessionId, filePath));

    const editResult = await handleEditTool(
      { snippet_id: snippet.id, old_string: content ? "beta" : "", new_string: "gamma" },
      context
    );
    assert.equal(editResult.ok, true, editResult.error);
    assert.equal(
      fs.readFileSync(filePath, "utf8"),
      (content ? content.replace("beta", "gamma") : "gamma").replace(/\n/g, os.EOL)
    );
  });
}

test("Write returns a current full-file snippet after overwriting a CRLF file", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "note.txt");
  const sessionId = "write-overwrite-snippet";
  const context = createContext(sessionId, workspace);
  fs.writeFileSync(filePath, "before\r\n");
  const read = await handleReadTool({ file_path: filePath }, context);
  assert.equal(read.ok, true);
  const oldSnippet = read.metadata?.snippet as { id: string };
  const oldVersion = getFileVersion(sessionId, filePath);

  const write = await handleWriteTool({ file_path: filePath, content: "alpha\r\nbeta\r\nlast\r\n" }, context);
  assert.equal(write.ok, true);
  const snippet = write.metadata?.snippet as { id: string; endLine: number };
  assert.ok(snippet?.id);
  assert.notEqual(snippet.id, oldSnippet.id);
  assert.equal(snippet.endLine, 4);
  assert.equal(getSnippet(sessionId, snippet.id)?.fileVersion, oldVersion + 1);
  const edit = await handleEditTool({ snippet_id: snippet.id, old_string: "last", new_string: "updated" }, context);
  assert.equal(edit.ok, true, edit.error);
  assert.equal(fs.readFileSync(filePath, "utf8"), "alpha\r\nbeta\r\nupdated\r\n");
});

for (const legacy of [false, true]) {
  test(`Write history restores file state${legacy ? " without legacy snippet metadata" : " and usable snippet IDs"}`, async () => {
    const workspace = createTempWorkspace();
    const filePath = path.join(workspace, "note.txt");
    const sessionId = `write-history-${legacy}`;
    const context = createContext(sessionId, workspace);
    const firstWrite = await handleWriteTool({ file_path: filePath, content: "before" }, context);
    const write = await handleWriteTool({ file_path: filePath, content: "alpha\nbeta\n" }, context);
    assert.equal(firstWrite.ok, true);
    assert.equal(write.ok, true);
    const snippet = write.metadata?.snippet as { id: string };
    assert.ok(snippet?.id);
    const version = getFileVersion(sessionId, filePath);
    const history = [firstWrite, write].map((result) => {
      const metadata = { ...result.metadata };
      if (legacy) delete metadata.snippet;
      return { role: "tool", content: JSON.stringify({ ...result, metadata }) };
    });

    clearSessionState(sessionId);
    rebuildSessionStateFromHistory(sessionId, history);
    assert.equal(getFileState(sessionId, filePath)?.content, "alpha\nbeta\n");
    assert.equal(getFileVersion(sessionId, filePath), version);
    if (legacy) {
      assert.equal(getSnippet(sessionId, snippet.id), null);
    } else {
      assert.equal(getSnippet(sessionId, snippet.id)?.fileVersion, version);
      assert.equal(getSnippet(sessionId, snippet.id)?.scopeType, "full");
      const edit = await handleEditTool({ snippet_id: snippet.id, old_string: "beta", new_string: "gamma" }, context);
      assert.equal(edit.ok, true, edit.error);
      // The first write has no newline, so subsequent writes preserve its detected LF ending.
      assert.equal(fs.readFileSync(filePath, "utf8"), "alpha\ngamma\n");
    }

    const nextWrite = await handleWriteTool({ file_path: filePath, content: "next" }, context);
    assert.equal(nextWrite.ok, true);
    if (!legacy) {
      const nextSnippet = nextWrite.metadata?.snippet as { id: string };
      assert.notEqual(nextSnippet.id, snippet.id);
      assert.notEqual(nextSnippet.id, (firstWrite.metadata?.snippet as { id: string }).id);
      assert.ok(getSnippet(sessionId, snippet.id));
    }
  });
}

test("Edit rejects external file changes after Write returns a snippet", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "note.txt");
  const context = createContext("write-snippet-external-change", workspace);
  const write = await handleWriteTool({ file_path: filePath, content: "alpha\nbeta\n" }, context);
  assert.equal(write.ok, true);
  const snippet = write.metadata?.snippet as { id: string };
  fs.writeFileSync(filePath, "external change\n");
  const futureTime = new Date(Date.now() + 2000);
  fs.utimesSync(filePath, futureTime, futureTime);
  const edit = await handleEditTool({ snippet_id: snippet.id, old_string: "beta", new_string: "gamma" }, context);
  assert.equal(edit.ok, false);
  assert.match(edit.error ?? "", /File has been modified/);
  assert.equal(fs.readFileSync(filePath, "utf8"), "external change\n");
});

test("Edit requires snippet_id even after Write refreshes file state", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "note.txt");

  const writeResult = await handleWriteTool(
    {
      file_path: filePath,
      content: "alpha\nbeta\n",
    },
    createContext("write-then-edit", workspace)
  );

  assert.equal(writeResult.ok, true);
  assert.equal(writeResult.metadata?.type, "create");
  assert.equal(writeResult.metadata?.cache_refreshed, true);

  const editResult = await handleEditTool(
    {
      file_path: filePath,
      old_string: "beta",
      new_string: "gamma",
    },
    createContext("write-then-edit", workspace)
  );

  assert.equal(editResult.ok, false);
  assert.match(editResult.error ?? "", /snippet_id/);
  assert.equal(fs.readFileSync(filePath, "utf8"), `alpha${os.EOL}beta${os.EOL}`);
});

test("Edit allows empty old_string when the file is empty", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "empty-edit.txt");
  fs.writeFileSync(filePath, "", "utf8");

  const sessionId = "edit-empty-existing";
  const snippet = await readSnippet(filePath, sessionId, workspace);

  const editResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: "",
      new_string: "initialized\n",
    },
    createContext(sessionId, workspace)
  );

  assert.equal(editResult.ok, true);
  assert.equal(editResult.metadata?.matched_via, "empty_file");
  assert.equal(editResult.metadata?.replaced_count, 1);
  assert.match(String(editResult.metadata?.diff_preview ?? ""), /\+initialized/);
  assert.equal(fs.readFileSync(filePath, "utf8"), "initialized\n");
});

test("Edit rejects empty old_string when the file is not empty", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "non-empty-edit.txt");
  fs.writeFileSync(filePath, "alpha\n", "utf8");

  const sessionId = "edit-empty-old-string-non-empty-file";
  const snippet = await readSnippet(filePath, sessionId, workspace);

  const editResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: "",
      new_string: "initialized\n",
    },
    createContext(sessionId, workspace)
  );

  assert.equal(editResult.ok, false);
  assert.equal(editResult.error, "old_string must not be empty unless the file is empty.");
  assert.equal(fs.readFileSync(filePath, "utf8"), "alpha\n");
});

test("Write requires a full read before overwriting an existing file", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "config.txt");
  fs.writeFileSync(filePath, "line1\nline2\nline3\n", "utf8");

  const sessionId = "write-full-read";
  await handleReadTool({ file_path: filePath, offset: 2, limit: 1 }, createContext(sessionId, workspace));

  const blockedResult = await handleWriteTool(
    {
      file_path: filePath,
      content: "rewritten",
    },
    createContext(sessionId, workspace)
  );

  assert.equal(blockedResult.ok, false);
  assert.equal(blockedResult.error, "Must read the full existing file before writing.");
});

test("Write can overwrite an existing empty file without a prior read", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "empty.txt");
  fs.writeFileSync(filePath, "", "utf8");

  const writeResult = await handleWriteTool(
    {
      file_path: filePath,
      content: "initialized\n",
    },
    createContext("write-empty-existing", workspace)
  );

  assert.equal(writeResult.ok, true);
  assert.equal(writeResult.metadata?.type, "update");
  assert.equal(writeResult.metadata?.cache_refreshed, true);
  assert.match(String(writeResult.metadata?.diff_preview ?? ""), /\+initialized/);
  assert.equal(fs.readFileSync(filePath, "utf8"), "initialized\n");
});

test("Edit rejects stale reads after the file changes on disk", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "stale.txt");
  fs.writeFileSync(filePath, "before\n", "utf8");

  const sessionId = "stale-edit";
  const snippet = await readSnippet(filePath, sessionId, workspace);

  fs.writeFileSync(filePath, "after\n", "utf8");
  const futureTime = new Date(Date.now() + 2000);
  fs.utimesSync(filePath, futureTime, futureTime);

  const editResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: "after",
      new_string: "final",
    },
    createContext(sessionId, workspace)
  );

  assert.equal(editResult.ok, false);
  assert.equal(editResult.error, "File has been modified since read. Read it again before editing.");
});

test("Write preserves the exact trailing newline policy from the provided content", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "newline.txt");

  const writeResult = await handleWriteTool(
    {
      file_path: filePath,
      content: "no trailing newline",
    },
    createContext("write-no-newline", workspace)
  );

  assert.equal(writeResult.ok, true);
  assert.match(String(writeResult.metadata?.diff_preview ?? ""), /\+no trailing newline/);
  assert.equal(fs.readFileSync(filePath, "utf8"), "no trailing newline");
});

test("Edit preserves CRLF line endings for existing files", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "windows.txt");
  fs.writeFileSync(filePath, "alpha\r\nbeta\r\n", "utf8");

  const sessionId = "crlf-edit";
  const snippet = await readSnippet(filePath, sessionId, workspace);

  const editResult = await handleEditTool(
    {
      snippet_id: snippet.id,
      old_string: "beta",
      new_string: "gamma",
    },
    createContext(sessionId, workspace)
  );

  assert.equal(editResult.ok, true);
  assert.equal(editResult.metadata?.line_endings, "CRLF");
  assert.equal(fs.readFileSync(filePath, "utf8"), "alpha\r\ngamma\r\n");
});

test("Read rejects images without attaching their contents", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "pixel.png");
  fs.writeFileSync(
    filePath,
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0X8AAAAASUVORK5CYII=",
      "base64"
    )
  );

  const readResult = await handleReadTool({ file_path: filePath }, createContext("image-read", workspace));

  assert.equal(readResult.ok, false);
  assert.match(readResult.error ?? "", /not supported by read/);
  assert.equal(readResult.followUpMessages, undefined);
});

test("Read reports PDFs as binary without attaching their contents", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "document.pdf");
  fs.writeFileSync(filePath, "%PDF-1.7\n" + "x".repeat(1024 * 1024));

  const readResult = await handleReadTool({ file_path: filePath }, createContext("pdf-read", workspace));

  assert.equal(readResult.ok, true);
  assert.equal(readResult.output, "WARNING: File is binary.");
  assert.deepEqual(readResult.metadata, {
    mime: "application/pdf",
    encoding: "base64",
    bytes: 1024 * 1024 + "%PDF-1.7\n".length,
    pageCount: 0,
  });
  assert.equal(readResult.followUpMessages, undefined);
});

function createContext(
  sessionId: string,
  projectRoot: string,
  overrides: Partial<ToolExecutionContext> = {}
): ToolExecutionContext {
  return {
    sessionId,
    projectRoot,
    toolCall: {
      id: "test-tool-call",
      type: "function",
      function: {
        name: "test",
        arguments: "{}",
      },
    },
    ...overrides,
  };
}

function createTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deepcode-tools-"));
  tempDirs.push(dir);
  return dir;
}

async function readSnippet(
  filePath: string,
  sessionId: string,
  workspace: string
): Promise<{ id: string; startLine: number; endLine: number }> {
  const readResult = await handleReadTool({ file_path: filePath }, createContext(sessionId, workspace));
  assert.equal(readResult.ok, true);
  const snippet = (readResult.metadata?.snippet ?? null) as {
    id: string;
    startLine: number;
    endLine: number;
  } | null;
  assert.ok(snippet);
  return snippet;
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await delay(25);
  }
  assert.equal(predicate(), true);
}

for (const [label, offset, limit, oldString, expected] of [
  ["crosses start", 3, 1, "b\nc\n", "a\nX\nd\ne\n"],
  ["crosses end", 2, 1, "b\nc\n", "a\nX\nd\ne\n"],
  ["contains snippet", 3, 1, "b\nc\nd\n", "a\nX\ne\n"],
  ["touches start only", 3, 1, "b\n", null],
  ["touches end only", 3, 1, "d\n", null],
  ["outside", 3, 1, "a\n", null],
] as const) {
  test(`Edit intersection ${label}`, async () => {
    const workspace = createTempWorkspace();
    const filePath = path.join(workspace, "intersection.txt");
    const original = "a\nb\nc\nd\ne\n";
    fs.writeFileSync(filePath, original);
    const context = createContext(workspace, workspace);
    const read = await handleReadTool({ file_path: filePath, offset, limit }, context);
    const result = await handleEditTool(
      { snippet_id: (read.metadata!.snippet as { id: string }).id, old_string: oldString, new_string: "X\n" },
      context
    );
    assert.equal(result.ok, expected !== null);
    assert.equal(fs.readFileSync(filePath, "utf8"), expected ?? original);
  });
}

test("Edit replaces a whole function intersecting a 15-line snippet without diagnosis", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "function.py");
  const oldString = Array.from({ length: 42 }, (_, index) => `line_${index}\n`).join("");
  fs.writeFileSync(filePath, oldString);
  const context = createContext(workspace, workspace, {
    createOpenAIClient: () => {
      throw new Error("Unexpected diagnosis");
    },
  });
  const read = await handleReadTool({ file_path: filePath, offset: 1, limit: 15 }, context);
  const result = await handleEditTool(
    { snippet_id: (read.metadata!.snippet as { id: string }).id, old_string: oldString, new_string: "replacement\n" },
    context
  );
  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(filePath, "utf8"), "replacement\n");
});

test("Edit replace_all counts only intersecting occurrences", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "duplicates.txt");
  fs.writeFileSync(filePath, "a\nb\na\nb\na\nb\n");
  const context = createContext(workspace, workspace);
  const read = await handleReadTool({ file_path: filePath, offset: 2, limit: 2 }, context);
  const args = { snippet_id: (read.metadata!.snippet as { id: string }).id, old_string: "a\nb\n", new_string: "X\n" };
  assert.equal((await handleEditTool(args, context)).ok, false);
  assert.equal((await handleEditTool({ ...args, replace_all: true, expected_occurrences: 3 }, context)).ok, false);
  const result = await handleEditTool({ ...args, replace_all: true, expected_occurrences: 2 }, context);
  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(filePath, "utf8"), "X\nX\na\nb\n");
});

test("Edit Tab correction can cross snippet boundaries", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "tabs.txt");
  fs.writeFileSync(filePath, "first\nsecond\nthird\n");
  const context = createContext(workspace, workspace);
  const read = await handleReadTool({ file_path: filePath, offset: 2, limit: 1 }, context);
  const result = await handleEditTool(
    {
      snippet_id: (read.metadata!.snippet as { id: string }).id,
      old_string: "first\n\tsecond\n\tthird",
      new_string: "updated",
    },
    context
  );
  assert.equal(result.ok, true);
  assert.equal(result.metadata?.matched_via, "line_leading_tab_correction");
  assert.equal(fs.readFileSync(filePath, "utf8"), "updated\n");
});

test("Edit cancellation before mutation preserves the file", async () => {
  const workspace = createTempWorkspace();
  const filePath = path.join(workspace, "cancel.txt");
  fs.writeFileSync(filePath, "original");
  const controller = new AbortController();
  const context = createContext(workspace, workspace, {
    signal: controller.signal,
    onBeforeFileMutation: () => controller.abort(),
  });
  const read = await handleReadTool({ file_path: filePath }, context);
  await assert.rejects(
    handleEditTool(
      { snippet_id: (read.metadata!.snippet as { id: string }).id, old_string: "original", new_string: "late" },
      context
    ),
    { name: "AbortError" }
  );
  assert.equal(fs.readFileSync(filePath, "utf8"), "original");
});
