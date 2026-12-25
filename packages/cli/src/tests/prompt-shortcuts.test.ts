import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import { Box, Static, renderToString } from "ink";
import { resolveSettingsSources } from "../../../core/src/settings";
import { PromptInput, type PromptSubmission } from "../ui/views/PromptInput";
import { ShortcutsPanel } from "../ui/views/ShortcutsPanel";
import { WelcomeScreen } from "../ui/views/WelcomeScreen";
import { getClipboardPasteShortcutLabel } from "../utils/clipboard-paste-shortcut";
import { terminal } from "./terminal-helper";
import { stripTerminalControls } from "./terminal-output";

function prompt(overrides: Partial<React.ComponentProps<typeof PromptInput>> = {}) {
  return React.createElement(PromptInput, {
    projectRoot: process.cwd(),
    screenWidth: 120,
    skills: [],
    modelConfig: { model: "test", thinkingEnabled: false, reasoningEffort: "high" },
    reasoningSummary: "off",
    promptHistory: [],
    busy: false,
    planMode: false,
    onSubmit() {},
    onPromptDraftApplied() {},
    onModelConfigChange: () => "",
    onPermissionSettingsChange: () => "",
    onReasoningSummaryChange: () => "",
    onPlanModeChange() {},
    onInterrupt() {},
    ...overrides,
  });
}

test("space selects the exact slash command even when a different skill is highlighted", async (t) => {
  const skill = { name: "planner", path: "/skills/planner/SKILL.md", description: "Planner" };
  const plans: boolean[] = [];
  const submissions: PromptSubmission[] = [];
  const h = await terminal(
    t,
    prompt({
      skills: [skill],
      onPlanModeChange: (enabled) => plans.push(enabled),
      onSubmit: (s) => void submissions.push(s),
    }),
    120
  );
  await h.send("/plan");
  assert.match(h.frame(), /> \/planner/);
  await h.send(" ");
  assert.deepEqual(plans, [true]);
  assert.equal(submissions.length, 0);

  await h.send("/planner");
  await h.send(" ");
  await h.send("task");
  await h.send("\r");
  assert.equal(submissions[0]?.text, "task");
  assert.deepEqual(submissions[0]?.selectedSkills, [skill]);
});

test("Enter and Tab still select the highlighted command from a partial name", async (t) => {
  const plans: boolean[] = [];
  const h = await terminal(t, prompt({ onPlanModeChange: (enabled) => plans.push(enabled) }), 120);
  for (const key of ["\r", "\t"]) {
    await h.send("/pla");
    await h.send(key);
  }
  assert.deepEqual(plans, [true, true]);
});

test("space opens the mode menu for /raw", async (t) => {
  const h = await terminal(t, prompt(), 120);
  await h.send("/raw");
  await h.send(" ");
  await h.waitForFrame(/Select mode/);
});

test("space stays in the draft for non-exact slash input or a cursor inside a command", async (t) => {
  const submissions: PromptSubmission[] = [];
  const h = await terminal(t, prompt({ onSubmit: (s) => void submissions.push(s) }), 120);
  for (const text of ["/", "/pla", "/pla n", "/plan1", "/PLAN"]) {
    await h.send(text);
    await h.send(" ");
    await h.send("\r");
    assert.equal(submissions.at(-1)?.text, text + " ");
  }
  await h.send("/plan");
  await h.send("\x1b[D");
  await h.send(" ");
  await h.send("\r");
  assert.equal(submissions.at(-1)?.text, "/pla n");
});

test("space keeps unavailable slash commands as text while busy", async (t) => {
  const h = await terminal(t, prompt({ busy: true, onPlanModeChange: () => assert.fail() }), 120);
  await h.send("/plan");
  await h.send(" ");
  await h.send("task");
  assert.match(h.frame(), /\/plan task/);
});

test("pasting a space after /plan preserves the one-shot plan submission", async (t) => {
  const submissions: PromptSubmission[] = [];
  const h = await terminal(t, prompt({ onSubmit: (s) => void submissions.push(s) }), 120);
  await h.send("/plan");
  await h.send("\x1b[200~ \x1b[201~");
  await h.send("task");
  await h.send("\r");
  assert.equal(submissions[0]?.text, "task");
  assert.equal(submissions[0]?.planMode, true);
});

test("empty prompt toggles shortcuts below the input without changing the draft or undo history", async (t) => {
  const submissions: PromptSubmission[] = [];
  const h = await terminal(t, prompt({ onSubmit: (s) => void submissions.push(s) }), 120);
  assert.match(h.frame(), / · \/ commands · \? shortcuts/);
  assert.doesNotMatch(h.frame(), /enter send|shift\+enter newline|@ files|ctrl\+d exit/);
  await h.send("dra");
  await h.send("ft");
  await h.send("\x15"); // Ctrl+U
  await h.send("?");
  assert.match(h.frame(), />\s*─+\s+Keyboard shortcuts/);
  assert.doesNotMatch(h.frame(), /Compose|Editing|Session|esc close|enter send|\? shortcuts/);
  await h.send("?");
  assert.doesNotMatch(h.frame(), /Keyboard shortcuts/);
  assert.match(h.frame(), /\? shortcuts/);
  await h.send("\x1b[45;5u"); // Undo
  await h.send("?");
  await h.send("\r");
  assert.equal(submissions[0]?.text, "draft?");
});

test("the footer refreshes the current branch after a task and omits detached HEAD", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deepcode-branch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=disabled-hooks", ...args], { cwd: root, env });
  const projectRoot = path.join(root, "project");
  fs.mkdirSync(projectRoot);
  const h = await terminal(t, prompt({ projectRoot }), 120);
  await h.waitForFrame(/project · \/ commands · \? shortcuts/);

  h.rerender(prompt({ projectRoot, busy: true }));
  await h.waitForFrame(/enter queue/);
  git("init", "-q", "-b", "initial");
  h.rerender(prompt({ projectRoot }));
  await h.waitForFrame(/project ⎇ initial · \/ commands · \? shortcuts/);

  h.rerender(prompt({ projectRoot, busy: true }));
  await h.waitForFrame(/enter queue/);
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "--no-gpg-sign",
    "-m",
    "test"
  );
  git("checkout", "-q", "-b", "feature/test");
  h.rerender(prompt({ projectRoot }));
  await h.waitForFrame(/project ⎇ feature\/test · \/ commands · \? shortcuts/);
  h.rerender(prompt({ projectRoot, screenWidth: 42 }));
  await h.waitForFrame(/…oject ⎇ …\/test · \/ commands · \? shortcuts/);

  h.rerender(prompt({ projectRoot, busy: true }));
  await h.waitForFrame(/enter queue/);
  git("checkout", "-q", "--detach");
  h.rerender(prompt({ projectRoot }));
  await h.waitForFrame(/project · \/ commands · \? shortcuts/);
  assert.doesNotMatch(h.frame(), /⎇/);
});

test("typing dismisses shortcuts and preserves literal question marks", async (t) => {
  const submissions: PromptSubmission[] = [];
  const h = await terminal(t, prompt({ screenWidth: 40, onSubmit: (s) => void submissions.push(s) }), 40);
  assert.match(h.frame(), / · \? shortcuts/);
  await h.send("?");
  await h.send("a");
  assert.doesNotMatch(h.frame(), /Keyboard shortcuts/);
  await h.send("?");
  await h.send("\r");
  for (const input of ["\x1b[200~?\x1b[201~", "？", "?text"]) {
    await h.send(input);
    assert.doesNotMatch(h.frame(), /Keyboard shortcuts/);
    await h.send("\r");
  }
  assert.deepEqual(
    submissions.map((s) => s.text),
    ["a?", "?", "？", "?text"]
  );
});

test("Esc closes shortcuts before interrupting a running task", async (t) => {
  let interruptions = 0;
  const h = await terminal(t, prompt({ busy: true, onInterrupt: () => interruptions++ }), 120);
  await h.send("?");
  assert.match(h.frame(), /Queue message/);
  await h.send("\x1b");
  assert.equal(interruptions, 0);
  assert.match(h.frame(), /enter queue · esc interrupt/);
  await h.send("\x1b");
  assert.equal(interruptions, 1);
});

for (const incrementalRendering of [true, false]) {
  test(`shortcuts keep the cursor on the prompt below a full welcome screen (incremental=${incrementalRendering})`, async (t) => {
    const width = 92;
    const settings = resolveSettingsSources({}, {}, { model: "deepseek-flash", baseURL: "https://example.com" }, {});
    const welcome = React.createElement(Static<string>, {
      items: ["welcome"],
      children: (key) => React.createElement(WelcomeScreen, { key, projectRoot: "/tmp", settings, skills: [], width }),
    });
    const input = prompt({ screenWidth: width, placeholder: "Type your message..." });
    const app = React.createElement(Box, { flexDirection: "column", width }, welcome, input);
    const h = await terminal(t, app, width, { rows: 24, incrementalRendering });
    const screen = h.screen!;
    for (const key of ["?", "\x1b", "?", "a"]) {
      await h.send(key);
      const buffer = screen.buffer.active;
      const row = buffer.getLine(buffer.viewportY + buffer.cursorY)?.translateToString(true);
      assert.match(row ?? "", key === "a" ? /^> a$/ : /^> +Type your message/);
      assert.equal(buffer.cursorX, key === "a" ? 3 : 2);
    }
  });
}

test("history search and slash commands keep question marks", async (t) => {
  const h = await terminal(t, prompt(), 120);
  await h.send("\x12");
  await h.send("?");
  assert.match(h.frame(), /reverse-i-search:.*\?/);
  await h.send("\x1b");
  await h.send("/");
  await h.send("?");
  assert.match(h.frame(), /> \/\?/);
});

test("an empty queued draft accepts literal question marks", async (t) => {
  const h = await terminal(t, prompt({ editingQueuedMessage: true }), 120);
  await h.send("?");
  assert.match(h.frame(), /> \?/);
});

test("a prompt with an image accepts literal question marks", async (t) => {
  const promptDraft = { nonce: 1, text: "", imageUrls: ["data:image/png;base64,test"] };
  const h = await terminal(t, prompt({ promptDraft }), 120);
  await h.send("?");
  assert.match(h.frame(), /> \?/);
  assert.doesNotMatch(h.frame(), /Keyboard shortcuts/);
});

test("shortcuts reflow from three columns to one and use the platform paste key", () => {
  for (const [width, rows] of [
    [120, 6],
    [70, 8],
    [40, 16],
  ]) {
    const frame = stripTerminalControls(
      renderToString(React.createElement(ShortcutsPanel, { width, busy: false }), { columns: width })
    );
    const lines = frame.trimEnd().split("\n");
    assert.equal(lines.length, rows + 2);
    assert.ok(lines.every((line) => line.length <= width));
    assert.ok(frame.includes(getClipboardPasteShortcutLabel().toLowerCase()));
    assert.match(frame, /shift\+enter +New line.*\n +ctrl\+j +New line/);
    assert.doesNotMatch(frame, /ctrl\+[xpn]\b/);
    assert.match(frame, /ctrl\+d\s+Exit \(twice\)/);
  }
});
