import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import stringWidth from "string-width";
import { formatPromptFooter } from "../ui/core/prompt-footer";

const hints = "/ commands · ? shortcuts";
const suffix = ` · ${hints}`;
const fixedWidth = stringWidth(` ⎇ ${suffix}`);

test("prompt footer uses the welcome path and only includes a branch separator with a branch", () => {
  assert.equal(formatPromptFooter(os.homedir(), "", 80), `~${suffix}`);
  const project = path.join(os.homedir(), "dev", "project");
  assert.equal(formatPromptFooter(project, "main", 80), `${path.join("~", "dev", "project")} ⎇ main${suffix}`);
});

test("prompt footer shares columns and redistributes space from short fields", () => {
  const project = path.join(os.homedir(), "directory", "project");
  const width = fixedWidth + 12;
  assert.equal(formatPromptFooter(project, "feature/branch", width), `…oject ⎇ …ranch${suffix}`);
  assert.equal(formatPromptFooter(project, "main", width), `…project ⎇ main${suffix}`);
  assert.equal(formatPromptFooter(os.homedir(), "feature/branch", width), `~ ⎇ …ure/branch${suffix}`);
  assert.equal(formatPromptFooter(project, "", stringWidth(suffix) + 8), `…project${suffix}`);
});

test("subagent names follow the branch or path and precede the command hints", () => {
  const root = os.homedir();
  assert.equal(formatPromptFooter(root, "master", 80, "gitlab-ci-check"), `~ ⎇ master · 🤖 gitlab-ci-check${suffix}`);
  assert.equal(formatPromptFooter(root, "", 80, "writer/check"), `~ · 🤖 writer/check${suffix}`);
  for (let width = 0; width <= 100; width++) {
    const line = formatPromptFooter(root, "feature/branch", width, "writer/reviewer/gitlab-ci-check");
    assert.ok(stringWidth(line) <= width, `${width}: ${line}`);
    if (width >= stringWidth(hints)) assert.ok(line.endsWith(hints));
  }
});

test("prompt footer keeps whole graphemes and fits a single line at every width", () => {
  const project = path.join(os.homedir(), "dev\nrepo", "中文");
  const branch = "feature/👩‍💻e\u0301x";
  assert.equal(formatPromptFooter(project, branch, fixedWidth + 10), `…中文 ⎇ …👩‍💻e\u0301x${suffix}`);
  for (const name of [branch, "main", ""]) {
    for (let width = 0; width <= 100; width++) {
      const line = formatPromptFooter(project, name, width);
      assert.ok(stringWidth(line) <= width, `${width}: ${line}`);
      assert.doesNotMatch(line, /[\r\n]/);
      if (width >= stringWidth(hints)) assert.ok(line.endsWith(hints));
    }
  }
  assert.equal(formatPromptFooter(project, branch, fixedWidth + 1), `…文${suffix}`);
  assert.equal(formatPromptFooter(project, branch, stringWidth(hints)), hints);
  assert.equal(formatPromptFooter(project, branch, 11), "? shortcuts");
  assert.equal(formatPromptFooter(project, branch, 1), "?");
});
