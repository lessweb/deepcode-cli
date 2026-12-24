import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

type FitPreview = (text: string, width: number, measure: (text: string) => number) => string;
const window: { fitThinkingPreview?: FitPreview } = {};
vm.runInNewContext(fs.readFileSync(new URL("../../resources/thinking-preview.js", import.meta.url), "utf8"), {
  window,
  Intl,
});
const fit = window.fitThinkingPreview!;
const measure = (text: string) => Array.from(text).length;

test("webview preview preserves brackets and keeps the latest text within the measured width", () => {
  assert.equal(fit("hello", 7, measure), "[hello]");
  assert.equal(fit("older latest", 11, measure), "[...latest]");
  assert.equal(fit("hello", 5, measure), "");
  assert.equal(fit("", 100, measure), "");
  assert.equal(fit("hello", 0, measure), "");
  assert.equal(fit("<b>text</b>", 100, measure), "[<b>text</b>]");
});

test("webview preview never splits a grapheme when fitting a narrow space", () => {
  const suffix = "👨‍👩‍👧‍👦é";
  const text = "older text 中文" + suffix;
  for (let width = 1; width < 50; width++) {
    const result = fit(text, width, measure);
    assert.ok(measure(result) <= width);
    if (result.startsWith("[...")) {
      const tail = result.slice(4, -1);
      const segments = Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text));
      assert.ok(segments.some((part) => text.slice(part.index) === tail));
    }
  }
  assert.equal(fit(text, measure(suffix) + 5, measure), `[...${suffix}]`);
});

const html = fs.readFileSync(new URL("../../resources/webview.html", import.meta.url), "utf8");
const section = (from: string, to: string) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));

test("waiting for agents keeps a single timed spinner until processing resumes or the session ends", () => {
  let now = 1000;
  const status = { textContent: "" };
  const preview = { hidden: false, textContent: "" };
  const timers = new Set<() => void>();
  const messages = {
    row: null as { innerHTML: string } | null,
    appendChild(row: { innerHTML: string }) {
      this.row = row;
    },
  };
  const context = vm.createContext({
    Date: { now: () => now },
    currentSessionId: "main",
    currentSessionStatus: "waiting_for_agent",
    currentRunningProcesses: null,
    currentLlmStreamProgress: null,
    lastMessageRole: "assistant",
    loadingUpdateTimer: null,
    setInterval(fn: () => void, delay: number) {
      assert.equal(delay, 1000);
      timers.add(fn);
      return fn;
    },
    clearInterval: (fn: () => void) => timers.delete(fn),
    messages,
    document: {
      createElement: () => ({
        dataset: {},
        parentNode: messages,
        appendChild(header: { innerHTML: string }) {
          Object.assign(this, { innerHTML: header.innerHTML });
        },
        remove: () => (messages.row = null),
        querySelector: (selector: string) => (selector === ".thinking-status" ? status : preview),
      }),
    },
    thinkingResizeObserver: { observe() {}, disconnect() {} },
    isAtMessageBottom: () => false,
    requestAnimationFrame() {},
    escapeHtml: (text: string) => text,
  });
  vm.runInContext(
    section("let currentThinkingBubbleElement", "const thinkingPreviewContext") +
      section("function removeThinkingBubble()", "function setLoading("),
    context
  );
  const update = (state: string) => {
    context.currentSessionStatus = state;
    vm.runInContext('updateLoadingBubble(currentSessionStatus === "processing")', context);
  };
  update("waiting_for_agent");
  const initial = messages.row;
  assert.match(initial!.innerHTML, /spinner-dot connect-to-prev/);
  assert.match(initial!.innerHTML, /Waiting<\/b>.*\(0s\)/);
  now += 14300;
  update("waiting_for_agent");
  assert.equal(messages.row, initial);
  assert.equal(timers.size, 1);
  timers.forEach((tick) => tick());
  assert.equal(status.textContent, "(14s)");
  assert.equal(preview.hidden, true);
  context.currentSessionId = "other";
  update("waiting_for_agent");
  assert.equal(status.textContent, "(0s)");
  update("processing");
  assert.match(messages.row!.innerHTML, /Thinking<\/b>/);
  now += 5000;
  update("waiting_for_agent");
  assert.equal(status.textContent, "(0s)");
  update("completed");
  assert.equal(messages.row, null);
  assert.equal(timers.size, 0);
});

test("streamed Markdown updates one bubble, hides the status preview and commits without replacing it", () => {
  const body = { innerHTML: "" };
  const statusPreview = { hidden: false, textContent: "", getBoundingClientRect: () => ({ width: 100 }) };
  const bubble = {
    dataset: {} as Record<string, string>,
    copySource: "",
    querySelector: () => body,
    remove: () => {
      removed++;
    },
  };
  let removed = 0;
  let created = 0;
  let scrolled = 0;
  const context = vm.createContext({
    currentThinkingBubbleElement: {
      querySelector: (selector: string) => (selector === ".thinking-preview" ? statusPreview : null),
    },
    currentLlmStreamProgress: null,
    agentWait: null,
    currentLlmRetry: null,
    currentRunningProcesses: null,
    currentSessionId: "s",
    streamingBubble: null,
    lastMessageRole: "user",
    isAtMessageBottom: () => false,
    scrollMessages: () => {
      scrolled++;
    },
    requestAnimationFrame: () => {},
    updateAllConnectionLines: () => {},
    messages: { children: [bubble], insertBefore: () => {} },
    document: { createDocumentFragment: () => ({}) },
    addBubble: (rendered: string, role: string, _meta: unknown, _connect: boolean, source: string) => {
      assert.equal(role, "assistant");
      created++;
      body.innerHTML = rendered;
      bubble.copySource = source;
      return bubble;
    },
    getComputedStyle: () => ({}),
    thinkingPreviewContext: { measureText: (text: string) => ({ width: measure(text) }) },
    window: { fitThinkingPreview: fit },
  });
  vm.runInContext(
    section("function removeStreamingBubble()", 'window.addEventListener("message"') +
      section("function updateThinkingBubbleContent()", "const thinkingPreviewContext"),
    context
  );
  const handler = section(
    '} else if (message.type === "llmStreamProgress") {',
    '} else if (message.type === "llmRetry") {'
  );
  const send = (
    streamingContent?: string,
    phase = "update",
    sessionId = "s",
    requestId = "r",
    estimatedTokens = 1501
  ) => {
    context.message = {
      type: "llmStreamProgress",
      progress: {
        phase,
        sessionId,
        requestId,
        streamingContent,
        estimatedTokens,
        previewText: "status",
        startedAt: new Date(0).toISOString(),
      },
      streamingHtml: streamingContent ? "<p>" + streamingContent + "</p>" : undefined,
    };
    vm.runInContext("(function(){ if(false){" + handler + "} })()", context);
  };
  send("wrong", "update", "another");
  assert.equal(created, 0);
  send(undefined, "update", "s", "r", 1500);
  assert.equal(statusPreview.hidden, true);
  send();
  assert.equal(statusPreview.hidden, false);
  send("partial");
  assert.equal(statusPreview.hidden, true);
  send(undefined, "end", "s", "old");
  assert.equal(removed, 0);
  send();
  assert.equal(removed, 1);
  assert.equal(statusPreview.hidden, false);
  send(undefined, "start", "s", "next");
  send("hello", "update", "s", "next");
  send("hello world", "end", "s", "next");
  assert.equal(body.innerHTML, "<p>hello world</p>");
  assert.equal(bubble.copySource, "hello world");
  vm.runInContext('addMessageBubble({role:"assistant",sessionId:"s",id:"final",content:"hello world"},true)', context);
  assert.equal(bubble.dataset.messageId, "final");
  assert.equal(context.streamingBubble, null);
  assert.equal(created, 2);
  assert.equal(scrolled, 0);
});
