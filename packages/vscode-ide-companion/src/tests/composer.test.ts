import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import type { SkillInfo } from "@vegamo/deepcode-core";
import * as DeepcodeComposer from "../composer.js";
import {
  ComposerState,
  buildComposerCommands,
  filterSlashCommands,
  getSlashToken,
  resolveSlashSubmission,
} from "../composer.js";

test("composer exposes only supported commands and shares CLI matching and parsing", () => {
  const skills = [
    { name: "plan", description: "A skill" },
    { name: "explain", description: "Explain" },
  ] as SkillInfo[];
  const items = buildComposerCommands(skills);
  assert.deepEqual(
    items.filter((item) => item.kind !== "skill").map((item) => item.name),
    ["skills", "plan", "new", "init", "resume", "worktree", "fork", "continue", "compact", "undo"]
  );
  assert.equal(getSlashToken("/"), "/");
  assert.equal(getSlashToken(" /plan"), null);
  assert.equal(getSlashToken("hello\n/plan"), null);
  assert.deepEqual(
    filterSlashCommands(items, "/PL").map((item) => item.name),
    ["plan", "plan", "explain"]
  );
  assert.deepEqual(filterSlashCommands(items, "/plan "), []);
  assert.equal(resolveSlashSubmission(items, "/plan")?.item.kind, "plan");
  const submission = resolveSlashSubmission(items, "/plan\nReview this\n  carefully");
  assert.equal(submission?.kind, "plan");
  assert.equal(submission?.kind === "plan" && submission.text, "Review this\n  carefully");
  assert.equal(resolveSlashSubmission(items, "/unknown"), null);
});

test("webview space only selects an exact visible command at the end of the input", () => {
  const html = fs.readFileSync(new URL("../../resources/webview.html", import.meta.url), "utf8");
  const start = html.indexOf('promptInput.addEventListener("keydown"');
  const end = html.indexOf("function removeStreamingBubble()", start);
  assert.ok(start >= 0 && end > start);
  const commands = buildComposerCommands([{ name: "planner", description: "Planner", path: "/planner/SKILL.md" }]);
  const promptInput = Object.assign(new EventTarget(), { value: "", selectionStart: 0, selectionEnd: 0 });
  const selected: string[] = [];
  const context = {
    DeepcodeComposer,
    promptInput,
    historyCursor: -1,
    slashPopup: { classList: { contains: () => context.slashMatches.length > 0 && !context.dismissed } },
    dismissed: false,
    slashMatches: commands,
    slashIndex: 0,
    selectSlashCommand: (item: (typeof commands)[number]) => selected.push(item.name),
  };
  vm.runInNewContext(html.slice(start, end), context);

  function press(text: string, options = {}, start = text.length, end = start) {
    Object.assign(promptInput, { value: text, selectionStart: start, selectionEnd: end });
    context.slashMatches = filterSlashCommands(commands, text);
    const event = Object.assign(new Event("keydown", { cancelable: true }), { key: " " }, options);
    promptInput.dispatchEvent(event);
    return event.defaultPrevented;
  }

  for (const text of ["/", "/pla", "/pla n", "/plan1", "/PLAN", "/plan task"]) {
    assert.equal(press(text), false, text);
  }
  assert.equal(press("/plan", {}, 4), false);
  assert.equal(press("/plan", {}, 3, 5), false);
  assert.equal(press("/plan", { isComposing: true }), false);
  assert.equal(press("/plan", { shiftKey: true }), false);
  context.dismissed = true;
  assert.equal(press("/plan"), false);
  context.dismissed = false;
  assert.deepEqual(selected, []);

  assert.equal(press("/plan"), true);
  assert.equal(press("/planner"), true);
  assert.equal(press("/pla", { key: "Enter" }), true);
  assert.deepEqual(selected, ["plan", "planner", "planner"]);
});

test("manual cancellation survives session events, but continuation preserves the running mode", () => {
  const state = new ComposerState();
  state.load("a", true, "");
  assert.equal(state.planMode, true);
  state.planMode = false;
  state.updateSession("a", true);
  assert.equal(state.requestMode(), false);
  assert.equal(state.requestMode({ isAnswers: true }), true);
  assert.equal(state.requestMode({ continuation: true }), true);
  state.updateSession("other-session", false);
  assert.equal(state.sessionId, "a");
  assert.equal(state.sessionPlanMode, true);
});

test("one-shot plan submission does not change the next input mode", () => {
  const state = new ComposerState();
  assert.equal(state.requestMode({ planMode: true }), true);
  state.save("");
  state.updateSession("created", true);
  assert.equal(state.planMode, false);
  assert.equal(state.requestMode(), false);
  assert.equal(state.requestMode({ isAnswers: true }), true);
  state.planMode = true;
  assert.equal(state.requestMode(), true);
});

test("draft text and manual mode choice survive session switches and reconstruction", () => {
  const state = new ComposerState();
  state.load("a", true, "");
  state.planMode = false;
  assert.equal(state.load("b", true, "Draft A"), "");
  assert.equal(state.planMode, true);
  assert.equal(state.load("a", true, "Draft B"), "Draft A");
  assert.equal(state.planMode, false);
  const restored = new ComposerState(state.save("Draft A"));
  assert.equal(restored.load("a", true, ""), "Draft A");
  assert.equal(restored.planMode, false);
  assert.equal(restored.load(null, false, "Draft A", true), "");
  assert.equal(restored.planMode, false);
});

test("a newly created session inherits the input draft without leaving a stale new-chat draft", () => {
  const state = new ComposerState();
  state.planMode = true;
  state.save("Next question");
  state.updateSession("a", true);
  const drafts = state.save("Next question");
  assert.equal(drafts.new, undefined);
  assert.deepEqual(drafts.a, { text: "Next question", planMode: true });
  assert.equal(state.load(null, false, "Next question", true), "");
  assert.equal(state.planMode, false);
});

test("replying to a pending plan stays in Plan mode, including after a one-shot request", () => {
  const state = new ComposerState();
  state.updateSession("a", true);
  assert.equal(state.planMode, false);
  assert.equal(state.offerPlanImplementation({ id: "plan-1", sessionId: "a" }), true);
  state.resolvePlanImplementation("stay");
  assert.equal(state.pendingPlanImplementation, null);
  assert.equal(state.requestMode(), true);
  state.updateSession("a", true);
  assert.equal(state.planMode, true);
});

test("implementation choices switch input to Default mode and only resolve once", () => {
  for (const choice of ["implement", "clear-context", "default"] as const) {
    const state = new ComposerState();
    state.load("a", true, "");
    state.offerPlanImplementation({ id: "plan-1", sessionId: "a" });
    assert.deepEqual(state.resolvePlanImplementation(choice), { id: "plan-1", sessionId: "a" });
    assert.equal(state.planMode, false);
    assert.equal(state.resolvePlanImplementation("stay"), null);
    assert.equal(state.planMode, false);
    state.updateSession("a", true);
    assert.equal(state.planMode, false);
  }
});

test("session changes dismiss the plan menu and ignore plans from other sessions", () => {
  const state = new ComposerState();
  state.load("a", true, "");
  state.offerPlanImplementation({ id: "plan-1", sessionId: "a" });
  state.load("b", false, "draft");
  assert.equal(state.pendingPlanImplementation, null);
  assert.equal(state.offerPlanImplementation({ id: "plan-1", sessionId: "a" }), false);
  assert.equal(state.planMode, false);
});
