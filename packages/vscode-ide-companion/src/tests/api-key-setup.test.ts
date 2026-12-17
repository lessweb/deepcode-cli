import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import vm from "node:vm";
import { resolveCurrentSettings, verifyAndSavePlusKey, type PlusSetupDependencies } from "@vegamo/deepcode-core";
import { ApiKeySetupController } from "../api-key-setup.js";

test("standalone setup page preserves paste shortcuts and handles Escape without sending a chat message", () => {
  const html = fs.readFileSync(new URL("../../resources/api-key-setup.html", import.meta.url), "utf8");
  assert.doesNotMatch(html, /<dialog|showModal|\.setState\(/);
  const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const posted: unknown[] = [];
  class Element extends EventTarget {
    querySelector(selector: string): Element {
      return selector === "input" ? input : new Element();
    }
    getElementById() {
      return new Element();
    }
    focus() {}
    select() {}
  }
  const input = new Element();
  const document = new Element();
  const window = new EventTarget();
  vm.runInNewContext(script, {
    document,
    window,
    acquireVsCodeApi: () => ({ postMessage: (message: unknown) => posted.push(message) }),
  });
  const state = (step: string) =>
    window.dispatchEvent(Object.assign(new Event("message"), { data: { type: "apiKeySetup", step } }));
  state("input");
  for (const shortcut of [{ metaKey: true }, { ctrlKey: true }]) {
    const event = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "v", ...shortcut });
    document.dispatchEvent(event);
    assert.equal(event.cancelBubble, false);
    assert.equal(event.defaultPrevented, false);
  }
  const paste = (text: string) => {
    const event = Object.assign(new Event("paste", { cancelable: true }), { clipboardData: { getData: () => text } });
    return input.dispatchEvent(event);
  };
  assert.equal(paste("sk-example"), true);
  assert.equal(paste("sk-first\nsk-second"), false);
  for (const step of ["confirm", "verifying", "input"]) {
    state(step);
    const escape = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
    document.dispatchEvent(escape);
    assert.equal(escape.defaultPrevented, true);
  }
  assert.deepEqual(
    JSON.parse(JSON.stringify(posted)),
    ["ready", "back", "back", "skip"].map((action) => ({ type: "apiKeySetup", action }))
  );
});

function setup(t: TestContext, checkSubscription?: PlusSetupDependencies["checkSubscription"]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "deepcode-vscode-key-"));
  const project = path.join(home, "project");
  const user = path.join(home, ".deepcode/settings.json");
  const plus = path.join(home, ".deepcode-plus/settings.json");
  const env = process.env;
  process.env = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("DEEPCODE_")));
  t.mock.method(os, "homedir", () => home);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    process.env = env;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const sent: unknown[] = [];
  const controller = new ApiKeySetupController(
    (trace) => resolveCurrentSettings(project, undefined, trace),
    (message) => sent.push(message),
    (value, signal) =>
      verifyAndSavePlusKey(value, signal, {
        checkSubscription: checkSubscription ?? (async () => assert.fail("unexpected probe")),
      })
  );
  const action = (action: string, key?: string) => controller.handle({ action, key });
  return { user, plus, project, sent, controller, action };
}

test("webview saves an ordinary key outside chat, preserving existing user settings", async (t) => {
  const { controller, sent, action, user, project, plus } = setup(t);
  const env = { BASE_URL: "https://u:p@example.invalid/v1?secret=test", MODEL: "existing-model" };
  fs.mkdirSync(path.dirname(user));
  fs.writeFileSync(user, JSON.stringify({ env, extra: true }));
  assert.equal(controller.start(), true);
  assert.equal(sent.length, 0);
  await action("ready");
  assert.deepEqual(sent.at(-1), { type: "apiKeySetup", step: "input", endpoint: "https://example.invalid" });
  await action("submit", "  ");
  assert.match(JSON.stringify(sent.at(-1)), /Enter an API Key/);
  await action("submit", "  sk-regular  ");
  assert.deepEqual(sent.at(-1), { type: "apiKeySetup", step: "done" });
  assert.deepEqual(JSON.parse(fs.readFileSync(user, "utf8")), { env: { ...env, API_KEY: "sk-regular" }, extra: true });
  assert.equal(resolveCurrentSettings(project).apiKey, "sk-regular");
  assert.equal(fs.existsSync(plus), false);
  assert.doesNotMatch(JSON.stringify(sent), /sk-regular|secret|u:p/);
  const count = sent.length;
  assert.equal(controller.start(), false);
  await action("submit", "other");
  assert.equal(sent.length, count);
  assert.equal(resolveCurrentSettings(project).apiKey, "sk-regular");
});

for (const size of [24, 26]) {
  test(`webview confirms Plus suffix length ${size} before verifying and writing`, async (t) => {
    const calls: string[] = [];
    const { controller, sent, action, user, plus } = setup(t, async (key) => {
      calls.push(key);
      return "full ability";
    });
    const value = "sk-" + "x".repeat(size);
    controller.start();
    await action("submit", " " + value + " ");
    assert.match(
      JSON.stringify(sent.at(-1)),
      size === 24 ? /即将启用DeepCode Plus订阅套餐API Key，是否继续？/ : /enable a DeepCode Plus subscription API Key/
    );
    await action("back");
    await action("confirm");
    assert.equal(calls.length, 0);
    assert.equal(fs.existsSync(plus), false);
    await action("submit", value);
    await Promise.all([action("confirm"), action("confirm")]);
    assert.deepEqual(calls, [value]);
    assert.deepEqual(JSON.parse(fs.readFileSync(plus, "utf8")), { env: { PLUS_API_KEY: value } });
    assert.equal(fs.existsSync(user), false);
    assert.doesNotMatch(JSON.stringify(sent), /sk-xxx/);
    assert.deepEqual(sent.slice(-2), [
      { type: "apiKeySetup", step: "verifying" },
      { type: "apiKeySetup", step: "done" },
    ]);
    const count = sent.length;
    assert.equal(controller.start(), false);
    assert.equal(sent.length, count);
  });
}

test("webview cancellation, failure and disposal never save Plus keys or deliver stale results", async (t) => {
  let release!: () => void;
  let checks = 0;
  const { controller, sent, action, user, plus } = setup(t, async () => {
    if (++checks === 2) return "api only";
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return "full ability";
  });
  const submit = () => action("submit", "sk-" + "y".repeat(24));
  controller.start();
  await submit();
  const first = action("confirm");
  await action("back");
  release();
  await first;
  assert.deepEqual(sent.at(-1), { type: "apiKeySetup", step: "input" });
  await submit();
  await action("confirm");
  assert.match(JSON.stringify(sent.at(-1)), /cannot use DeepCode Plus/);
  await submit();
  const last = action("confirm");
  const count = sent.length;
  controller.dispose();
  release();
  await last;
  assert.equal(sent.length, count);
  assert.equal(fs.existsSync(plus) || fs.existsSync(user), false);
});

test("skipping survives ready events and never writes a key", async (t) => {
  const { controller, action, user, sent } = setup(t);
  assert.equal(controller.start(), true);
  await action("ready");
  await action("skip");
  assert.equal(controller.start(), false);
  await action("submit", "ignored");
  assert.equal(sent.length, 2);
  assert.equal(fs.existsSync(user), false);
});

test("an environment key configured while the sidebar was open takes precedence", async (t) => {
  const { controller, sent, action, user } = setup(t);
  controller.start();
  process.env.DEEPCODE_API_KEY = "configured";
  await action("submit", "ignored");
  assert.deepEqual(sent.at(-1), { type: "apiKeySetup", step: "done" });
  assert.equal(fs.existsSync(user), false);
});
