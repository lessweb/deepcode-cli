import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import React from "react";
import { Models } from "openai/resources/models";
import { DEFAULT_BASE_URL, SessionManager, resolveCurrentSettings, verifyAndSavePlusKey } from "@vegamo/deepcode-core";
import { ApiKeySetupPrompt } from "../ui/views/ApiKeySetupPrompt";
import AppContainer from "../ui/views/AppContainer";
import { terminal } from "./terminal-helper";

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deepcode-key-setup-"));
  const projectRoot = path.join(root, "project");
  fs.mkdirSync(projectRoot);
  const env = process.env;
  process.env = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("DEEPCODE_")));
  t.mock.method(os, "homedir", () => root);
  syncBuiltinESMExports();
  t.mock.method(Models.prototype, "list", async () => ({ data: [] }));
  t.mock.method(SessionManager.prototype, "initMcpServers", async () => {});
  t.mock.method(SessionManager.prototype, "listSkills", async () => []);
  t.mock.method(SessionManager.prototype, "listSessions", () => []);
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    process.env = env;
    return fs.promises.rm(root, { recursive: true, force: true, maxRetries: 6 });
  });
  const app = (key = 0, initialPrompt?: string) =>
    React.createElement(AppContainer, {
      key,
      projectRoot,
      version: "test",
      initialPrompt,
      resumeSessionId: undefined,
      forkSessionId: undefined,
      onRestart() {},
    });
  return {
    app,
    projectRoot,
    user: path.join(root, ".deepcode/settings.json"),
    plus: path.join(root, ".deepcode-plus/settings.json"),
    project: path.join(projectRoot, ".deepcode/settings.json"),
  };
}

function write(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}

for (const action of ["save", "skip"] as const) {
  test(`welcome stays above key setup and appears only once after ${action}`, async (t) => {
    const { app, project } = setup(t);
    write(project, { model: "deepseek-v4-pro" });
    const h = await terminal(t, app(), 80, { rows: 30, incrementalRendering: action === "save" });
    const buffer = h.screen!.buffer.active;
    const contents = () =>
      Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true)).join("\n");

    assert.match(contents(), /Deep Code\s+\(vtest\)[\s\S]*deepseek-v4-pro[\s\S]*Tips:[\s\S]*DeepSeek API Key/);
    assert.doesNotMatch(contents(), /Type your message/);
    if (action === "skip") {
      await h.send("sk-" + "x".repeat(24) + "\r");
      assert.match(contents(), /Deep Code\s+\(vtest\)[\s\S]*Plus订阅套餐/);
      await h.send("\x1b");
      await h.send("\x1b");
    } else {
      await h.send("sk-ordinary-key\r");
    }
    assert.equal(contents().match(/Deep Code\s+\(vtest\)/g)?.length, 1);
    assert.match(contents(), /Type your message/);
    assert.doesNotMatch(contents(), /DeepSeek API Key|sk-ordinary-key|sk-xxx/);
  });
}

test("first run shows plain text, saves only the user key and skips setup on restart", async (t) => {
  const { app, user, project, plus, projectRoot } = setup(t);
  const h = await terminal(t, app(), 100);
  assert.match(h.frame(), /DeepSeek API Key/);
  await h.send("\r");
  assert.match(h.frame(), /Enter an API Key/);
  await h.send("\x1b[200~  sk-ordinary-key\n\x1b[201~");
  assert.match(h.frame(), /sk-ordinary-key/);
  await h.send("\x7f");
  await h.send("y2\r");
  assert.doesNotMatch(h.frame(), /DeepSeek API Key|sk-ordinary-key/);
  assert.equal(resolveCurrentSettings(projectRoot).apiKey, "sk-ordinary-key2");
  assert.deepEqual(JSON.parse(fs.readFileSync(user, "utf8")), { env: { API_KEY: "sk-ordinary-key2" } });
  if (process.platform !== "win32") assert.equal(fs.statSync(user).mode & 0o077, 0);
  assert.equal(fs.existsSync(project), false);
  assert.equal(fs.existsSync(plus), false);
  h.rerender(app(1));
  await h.send("");
  assert.doesNotMatch(h.frame(), /DeepSeek API Key/);
});

test("--prompt waits for setup and submits only the original request once", async (t) => {
  const { app, projectRoot } = setup(t);
  const requests: { prompt: { text: string }; configured: boolean }[] = [];
  t.mock.method(SessionManager.prototype, "handleUserPrompt", async (prompt: { text: string }) => {
    requests.push({ prompt, configured: Boolean(resolveCurrentSettings(projectRoot).apiKey) });
  });
  const h = await terminal(t, app(0, "hello"));
  await h.send("sk-example");
  assert.equal(requests.length, 0);
  await h.send("\r");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].prompt.text, "hello");
  assert.equal(requests[0].configured, true);
  assert.doesNotMatch(JSON.stringify(requests), /sk-example/);
});

test("the custom endpoint is visible and saving preserves other settings", async (t) => {
  const { app, user, project } = setup(t);
  const env = { BASE_URL: "https://example.invalid/v1", MODEL: "deepseek-flash" };
  write(user, { env, extra: 1 });
  write(project, {});
  const h = await terminal(t, app());
  assert.match(h.frame(), /https:\/\/example.invalid/);
  const key = "sk-" + "x".repeat(25);
  await h.send(key + "\r");
  assert.deepEqual(JSON.parse(fs.readFileSync(user, "utf8")), { env: { ...env, API_KEY: key }, extra: 1 });
  assert.equal(fs.readFileSync(project, "utf8"), "{}");
});

test("malformed settings are preserved, and Esc skips without saving", async (t) => {
  const { app, user } = setup(t);
  write(user, {});
  fs.writeFileSync(user, '{"secret":"hidden",oops}');
  const h = await terminal(t, app());
  await h.send("sk-example\r");
  assert.match(h.frame(), /Unable to save/);
  assert.doesNotMatch(h.frame(), /hidden/);
  await h.send("\x1b");
  assert.doesNotMatch(h.frame(), /DeepSeek API Key|sk-example/);
  assert.equal(fs.readFileSync(user, "utf8"), '{"secret":"hidden",oops}');
});

for (const length of [24, 26]) {
  test(`Plus key with ${length} suffix characters requires localized confirmation before verification`, async (t) => {
    const { user, plus } = setup(t);
    const key = "sk-" + "x".repeat(length);
    const verified: string[] = [];
    let done = false;
    const h = await terminal(
      t,
      React.createElement(ApiKeySetupPrompt, {
        baseURL: DEFAULT_BASE_URL,
        subscriptionPlan: "default",
        onDone: () => {
          done = true;
        },
        verifyPlus: (value, signal) =>
          verifyAndSavePlusKey(value, signal, {
            checkSubscription: async (input) => {
              verified.push(input);
              return "full ability";
            },
          }),
      })
    );
    await h.send("  " + key + "  \r");
    assert.match(
      h.frame(),
      length === 24 ? /即将启用DeepCode Plus订阅套餐API Key，是否继续？/ : /enable a DeepCode Plus subscription API Key/
    );
    assert.doesNotMatch(h.frame(), /sk-xxx/);
    assert.match(h.frame(), length === 24 ? /否，重新输入/ : /No, re-enter API Key/);
    await h.send("\x1b[B");
    await h.send("\r");
    assert.match(h.frame(), /DeepSeek API Key/);
    assert.deepEqual(verified, []);
    assert.equal(fs.existsSync(plus), false);
    assert.doesNotMatch(h.frame(), /sk-xxx/);
    await h.send(key + "\r");
    await h.send("\r");
    assert.deepEqual(verified, [key]);
    assert.equal(done, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(plus, "utf8")), { env: { PLUS_API_KEY: key } });
    assert.equal(fs.existsSync(user), false);
  });
}

test("cancelled and failed Plus checks leave both files untouched", async (t) => {
  const { user, plus } = setup(t);
  let finish!: () => void;
  let checks = 0;
  const h = await terminal(
    t,
    React.createElement(ApiKeySetupPrompt, {
      baseURL: DEFAULT_BASE_URL,
      subscriptionPlan: "default",
      onDone: () => assert.fail("unexpected success"),
      verifyPlus: (value, signal) =>
        verifyAndSavePlusKey(value, signal, {
          checkSubscription: async () => {
            if (++checks === 1) {
              await new Promise<void>((resolve) => {
                finish = resolve;
              });
              return "full ability";
            }
            return "api only";
          },
        }),
    })
  );
  await h.send("sk-" + "x".repeat(26) + "\r");
  await h.send("\r");
  assert.match(h.frame(), /Verifying Plus/);
  await h.send("\x1b");
  finish();
  await h.send("\r");
  await h.send("\r");
  assert.match(h.frame(), /cannot use DeepCode Plus/);
  assert.equal(fs.existsSync(plus), false);
  assert.equal(fs.existsSync(user), false);
});

test("environment, project and enabled Plus credentials bypass the prompt", async (t) => {
  const { app, project, plus } = setup(t);
  process.env.DEEPCODE_API_KEY = "example";
  const h = await terminal(t, app());
  assert.doesNotMatch(h.frame(), /DeepSeek API Key/);
  delete process.env.DEEPCODE_API_KEY;
  write(project, { env: { API_KEY: "example" } });
  h.rerender(app(1));
  await h.send("");
  assert.doesNotMatch(h.frame(), /DeepSeek API Key/);
  write(project, {});
  const env = { PLUS_API_KEY: "sk-" + "x".repeat(26) };
  write(plus, { env });
  h.rerender(app(2));
  await h.send("");
  assert.doesNotMatch(h.frame(), /DeepSeek API Key/);
  write(plus, { env, subscriptionPlan: "off" });
  h.rerender(app(3));
  await h.send("");
  assert.match(h.frame(), /DeepSeek API Key/);
});

test("an empty project override cannot silently replace a hidden user key", async (t) => {
  const { app, project, user } = setup(t);
  write(user, { env: { API_KEY: "existing" } });
  write(project, { env: { API_KEY: "" } });
  const h = await terminal(t, app());
  await h.send("new-key\r");
  assert.match(h.frame(), /empty override/);
  assert.equal(JSON.parse(fs.readFileSync(user, "utf8")).env.API_KEY, "existing");
  assert.equal(JSON.parse(fs.readFileSync(project, "utf8")).env.API_KEY, "");
});

test("Esc skips a fresh setup without writing a key or starting a request", async (t) => {
  const { app, user, plus } = setup(t);
  const h = await terminal(t, app());
  await h.send("sk-example");
  await h.send("\x1b");
  assert.doesNotMatch(h.frame(), /DeepSeek API Key|sk-example|API key not found/);
  assert.equal(fs.existsSync(user), false);
  assert.equal(fs.existsSync(plus), false);
});
