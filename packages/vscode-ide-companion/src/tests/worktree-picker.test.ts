import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

const html = fs.readFileSync(new URL("../../resources/webview.html", import.meta.url), "utf8");
function section(start: string, end: string) {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  return html.slice(from, to);
}

class Element {
  value = "";
  textContent = "";
  clientHeight = 100;
  offsetHeight = 50;
  children: (Element | string)[] = [];
  classes = new Set<string>();
  classList = {
    add: (name: string) => this.classes.add(name),
    remove: (name: string) => this.classes.delete(name),
    contains: (name: string) => this.classes.has(name),
    toggle: (name: string, active: boolean) => (active ? this.classes.add(name) : this.classes.delete(name)),
  };
  listeners = new Map<string, (event?: unknown) => void>();
  addEventListener(type: string, listener: (event?: unknown) => void) {
    this.listeners.set(type, listener);
  }
  append(...nodes: (Element | string)[]) {
    this.children.push(...nodes);
  }
  appendChild(node: Element) {
    this.children.push(node);
  }
  replaceChildren() {
    this.children = [];
  }
  setAttribute() {}
  removeAttribute() {}
  focus() {}
  scrollIntoView() {}
}

const trees = [
  { path: "/repo", branch: "main", source: true },
  { path: "/feature", branch: "test", current: true },
  { path: "/other", branch: null, locked: true },
  { path: "/gone", branch: "old", missing: true },
];
const sessions = [
  { id: "one", summary: "source", worktreePath: "/repo" },
  { id: "two", summary: "feature", worktreePath: "/feature" },
  { id: "three", summary: "old", worktreePath: "/gone", missing: true },
];

function picker() {
  const sent: Record<string, unknown>[] = [];
  const input = new Element();
  const footer = new Element();
  const ctx = vm.createContext({
    currentSessionId: "two",
    worktreePicker: null,
    allSessions: sessions,
    pickerIndex: 0,
    pickerRows: [],
    document: { createElement: () => new Element(), addEventListener() {} },
    sessionSearchInput: input,
    sessionDropdown: new Element(),
    sessionSelector: new Element(),
    sessionDropdownList: new Element(),
    pickerScope: new Element(),
    pickerFooter: footer,
    promptInput: new Element(),
    isProcessing: () => false,
    vscode: { postMessage: (message: Record<string, unknown>) => sent.push(message) },
  });
  vm.runInContext(section("function updateSessionDropdown(", "function interruptRequest()"), ctx);
  const receive = vm.runInContext(
    "(message) => {" +
      section('if (message.type === "openSessionPicker")', 'if (message.type === "olderHistory")') +
      "}",
    ctx
  );
  receive({ type: "openWorktreePicker", worktrees: trees, sourceRoot: "/repo" });
  function key(key: string, ctrlKey = false) {
    let handled = false;
    input.listeners.get("keydown")!({
      key,
      ctrlKey,
      preventDefault() {
        handled = true;
      },
      stopPropagation() {},
    });
    assert.ok(handled, key);
  }
  function search(value: string) {
    input.value = value;
    input.listeners.get("input")!();
  }
  return { ctx, receive, key, search, sent, footer };
}

test("worktree search, navigation, selection and add are scoped to the picker", () => {
  const { key, ctx, search, sent, receive } = picker();
  assert.equal(ctx.pickerRows[1].item.children[1].textContent, "← current");
  key("PageDown");
  assert.equal(ctx.pickerIndex, 2);
  key("PageUp");
  assert.equal(ctx.pickerIndex, 0);
  search("TEST");
  key("Enter");
  assert.equal(sent[0].action, "select");
  assert.equal(sent[0].path, "/feature");
  receive({ type: "worktreeError", message: "Unavailable" });
  search("no match");
  key("a", true);
  assert.equal(sent[1].action, "add");
  receive({ type: "closeWorktreePicker" });
  assert.equal(ctx.worktreePicker, null);
});

test("filtered resume preserves the worktree search, survives refresh, and resets on ordinary resume", () => {
  const { key, ctx, receive, search } = picker();
  search("feature");
  key("r", true);
  ctx.updateSessionDropdown(sessions);
  assert.equal(ctx.pickerRows.length, 1);
  assert.equal(ctx.pickerRows[0].entry.id, "two");
  assert.equal(ctx.pickerRows[0].item.children[1].textContent, "← current");
  search("none");
  key("Escape");
  assert.equal(ctx.pickerRows.length, 1);
  key("Escape");
  assert.equal(ctx.pickerRows[0].entry.path, "/feature");
  key("r", true);
  receive({ type: "openSessionPicker" });
  assert.equal(ctx.pickerRows.length, sessions.length);
});

test("missing worktree still allows reading previous sessions", () => {
  const { key, search, sent } = picker();
  search("/gone");
  key("Enter");
  assert.equal(sent.length, 0);
  key("r", true);
  key("Enter");
  assert.equal(sent[0].type, "selectSession");
  assert.equal(sent[0].sessionId, "three");
});

test("only confirmed worktree deletions return the host token, including the current checkout", () => {
  const { key, sent, receive, footer } = picker();
  key("Delete");
  key("PageDown");
  key("Delete");
  assert.equal(sent.length, 0);
  key("ArrowUp");
  key("Delete");
  assert.equal(sent[0].action, "prepareDelete");
  const confirmation = {
    type: "worktreeDeleteConfirmation",
    path: "/feature",
    dirty: true,
    unmerged: true,
    token: "token",
  };
  receive(confirmation);
  assert.match(footer.textContent, /Uncommitted.*unmerged.*\[Delete\? Enter=yes, Esc=no\]/);
  key("Escape");
  assert.equal(sent.length, 1);
  key("Delete");
  receive(confirmation);
  key("ArrowDown");
  key("Enter");
  key("Enter");
  assert.equal(sent.length, 3);
  assert.equal(sent[2].action, "delete");
  assert.equal(sent[2].token, "token");
  assert.equal(sent[2].path, "/feature");
});

test("read-only history preserves the draft and prevents sending while allowing /worktree", () => {
  const sent: unknown[] = [];
  const ctx = vm.createContext({
    undoRequest: null,
    editingQueue: null,
    availableSkills: [],
    missingWorktree: { hidden: false },
    promptInput: { value: "do something" },
    sendButton: { disabled: false },
    isProcessing: () => false,
    canInterrupt: () => false,
    getAttachedImageUrls: () => [],
    DeepcodeComposer: {
      buildComposerCommands: () => [],
      resolveSlashSubmission: (_commands: unknown, text: string) =>
        text === "/worktree" ? { kind: "command", item: "worktree" } : null,
    },
    selectSlashCommand: (command: string) => sent.push(command),
  });
  vm.runInContext(section("function sendUserPromptText(", 'sessionSelector.addEventListener("click"'), ctx);
  ctx.sendPrompt();
  assert.equal(ctx.promptInput.value, "do something");
  assert.equal(ctx.sendUserPromptText("answer"), false);
  ctx.promptInput.value = "/worktree";
  ctx.sendPrompt();
  assert.deepEqual(sent, ["worktree"]);
});
