import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
import {
  buildSkillCatalogPrompt,
  buildSkillDocumentsPrompt,
  getPlanModePrompt,
  getRuntimeContext,
  getSystemPrompt,
  getTools,
} from "../prompt";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test("getTools always includes WebSearch", () => {
  const names = getTools().map((tool) => tool.function.name);
  assert.equal(names.includes("WebSearch"), true);
});

test("subagent prompt and function schema agree and honor the delegation limit", () => {
  const template = fs.readFileSync(path.join(repoRoot, "templates", "tools", "subagent.md"), "utf8").trim();
  const schema = template.match(/```json\r?\n([\s\S]+?)\r?\n```/);
  assert.ok(schema);
  const tool = getTools().find((item) => item.function.name === "subagent");
  assert.deepEqual(tool?.function.parameters, JSON.parse(schema[1]));
  for (const nonInteractive of [false, true]) {
    for (const subagentEnabled of [true, false]) {
      const options = { nonInteractive, subagentEnabled };
      const prompt = getSystemPrompt("/tmp/project", options);
      assert.equal(prompt.includes(template), subagentEnabled);
      assert.equal(prompt.includes("## AskUserQuestion"), !nonInteractive);
      assert.equal(
        getTools(options).some((item) => item.function.name === "subagent"),
        subagentEnabled
      );
    }
  }
});

test("image tools match the current model's multimodal capability", () => {
  const nonMultimodalTools = getTools({ model: "gpt-4o" }).map((tool) => tool.function.name);
  const multimodalTools = getTools({ model: "deepseek-v4-flash-vision-exp" }).map((tool) => tool.function.name);

  assert.equal(nonMultimodalTools.includes("UnderstandImage"), true);
  assert.equal(nonMultimodalTools.includes("ReadImage"), false);
  assert.equal(multimodalTools.includes("UnderstandImage"), false);
  assert.equal(multimodalTools.includes("ReadImage"), true);
  assert.equal(getSystemPrompt("/tmp/project", { model: "gpt-4o" }).includes("## UnderstandImage"), true);
  assert.equal(getSystemPrompt("/tmp/project", { model: "gpt-4o" }).includes("## ReadImage"), false);
  assert.equal(
    getSystemPrompt("/tmp/project", { model: "deepseek-v4-flash-vision-exp" }).includes("## UnderstandImage"),
    false
  );
  assert.equal(
    getSystemPrompt("/tmp/project", { model: "deepseek-v4-flash-vision-exp" }).includes("## ReadImage"),
    true
  );
});

test("multimodal config overrides model-based multimodal detection", () => {
  // "off" forces non-multimodal behavior even for a multimodal model.
  const forcedOffTools = getTools({ model: "custom-vision-model", multimodal: "off" }).map(
    (tool) => tool.function.name
  );
  assert.equal(forcedOffTools.includes("UnderstandImage"), true);
  assert.equal(forcedOffTools.includes("ReadImage"), false);
  assert.equal(
    getSystemPrompt("/tmp/project", { model: "custom-vision-model", multimodal: "off" }).includes("## UnderstandImage"),
    true
  );

  // "on" forces multimodal behavior even for a non-multimodal model.
  const forcedOnTools = getTools({ model: "deepseek-chat", multimodal: "on" }).map((tool) => tool.function.name);
  assert.equal(forcedOnTools.includes("UnderstandImage"), false);
  assert.equal(forcedOnTools.includes("ReadImage"), true);
  assert.equal(
    getSystemPrompt("/tmp/project", { model: "deepseek-chat", multimodal: "on" }).includes("## UnderstandImage"),
    false
  );
});

test("interactive prompt and tools include AskUserQuestion", () => {
  assert.equal(getSystemPrompt("/tmp/project").includes("## AskUserQuestion"), true);
  assert.equal(
    getTools().some((tool) => tool.function.name === "AskUserQuestion"),
    true
  );
});

test("non-interactive prompt and tools exclude only AskUserQuestion", () => {
  const externalTool = {
    type: "function" as const,
    function: {
      name: "mcp_example",
      description: "MCP example",
      parameters: { type: "object" as const, properties: {} },
    },
  };
  const prompt = getSystemPrompt("/tmp/project", { nonInteractive: true });
  const names = getTools({ nonInteractive: true }, [externalTool]).map((tool) => tool.function.name);

  assert.equal(prompt.includes("## AskUserQuestion"), false);
  assert.equal(prompt.includes("## Bash"), true);
  assert.equal(names.includes("AskUserQuestion"), false);
  assert.equal(names.includes("bash"), true);
  assert.equal(names.includes("mcp_example"), true);
});

test("getTools includes UpdatePlan with string plan schema", () => {
  const tool = getTools().find((candidate) => candidate.function.name === "UpdatePlan");
  assert.ok(tool);
  assert.deepEqual(tool.function.parameters.required, ["plan"]);
  assert.equal((tool.function.parameters.properties.plan as { type?: unknown }).type, "string");
});

test("getTools includes skill with the exact load-skill schema", () => {
  const tool = getTools().find((candidate) => candidate.function.name === "skill");
  assert.ok(tool);
  assert.equal(
    tool.function.description,
    "Load the full instructions for an available skill. Call this with the exact skill name from the session skill catalog before acting on a task that names or clearly matches that skill."
  );
  assert.deepEqual(tool.function.parameters.required, ["name"]);
  assert.equal((tool.function.parameters.properties.name as { type?: unknown }).type, "string");
  assert.equal(
    (tool.function.parameters.properties.name as { description?: unknown }).description,
    "The exact skill name from the available skills list."
  );
});

test("buildSkillCatalogPrompt renders previous and new preloaded skills", () => {
  const prompt = buildSkillCatalogPrompt([
    { name: "skill-writer", description: "Write a SKILL.md" },
    { name: "code-review", description: "Review code" },
  ]);

  assert.match(prompt, /<available_skills>/);
  assert.match(prompt, /- `skill-writer`: Write a SKILL\.md/);
  assert.match(prompt, /- `code-review`: Review code/);
  assert.match(prompt, /call the `skill` tool with the exact skill name/);
  assert.match(prompt, /A user may also invoke a skill directly/);
});

test("getTools requires bash sideEffects permission scopes", () => {
  const tool = getTools().find((candidate) => candidate.function.name === "bash");
  assert.ok(tool);
  assert.deepEqual(tool.function.parameters.required, ["command", "sideEffects"]);
  const sideEffects = tool.function.parameters.properties.sideEffects as {
    type?: unknown;
    items?: { enum?: unknown[] };
  };
  assert.equal(sideEffects.type, "array");
  assert.equal(sideEffects.items?.enum?.includes("read-in-tmp"), true);
  assert.equal(sideEffects.items?.enum?.includes("write-in-tmp"), true);
  assert.equal(sideEffects.items?.enum?.includes("write-out-cwd"), true);
  assert.equal(sideEffects.items?.enum?.includes("unknown"), true);
  const runInBackground = tool.function.parameters.properties.run_in_background as { type?: unknown };
  assert.equal(runInBackground.type, "boolean");
});

test("getTools does not expose the unused PDF pages parameter", () => {
  const tool = getTools().find((candidate) => candidate.function.name === "read");
  assert.ok(tool);
  assert.equal("pages" in tool.function.parameters.properties, false);
});

test("getSystemPrompt always includes WebSearch docs", () => {
  const prompt = getSystemPrompt("/tmp/project");
  assert.equal(prompt.includes("## WebSearch"), true);
});

test("getSystemPrompt includes UpdatePlan docs", () => {
  const prompt = getSystemPrompt("/tmp/project");
  assert.equal(prompt.includes("## UpdatePlan"), true);
  assert.equal(prompt.includes("The `plan` argument is a markdown string, not an array of step objects."), true);
});

test("getSystemPrompt includes Bash background guidance", () => {
  const prompt = getSystemPrompt("/tmp/project");
  assert.equal(prompt.includes("run_in_background: true"), true);
  assert.equal(prompt.includes("do NOT add `&`"), true);
  assert.equal(prompt.includes("use the `stopCommand` returned in the tool result metadata"), true);
  assert.equal(prompt.includes("stop background tasks that has not reported a completed state"), true);
});

test("getSystemPrompt does not include runtime context", () => {
  const prompt = getSystemPrompt("/tmp/project");
  assert.equal(prompt.includes("# Local Workspace Environment"), false);
  assert.equal(prompt.includes('"root path": "/tmp/project"'), false);
});

test("getPlanModePrompt loads the dedicated Plan Mode template", () => {
  const prompt = getPlanModePrompt();
  assert.equal(prompt.includes("# Plan Mode (Conversational)"), true);
  assert.equal(prompt.includes("<proposed_plan>"), true);
});

test("buildSkillDocumentsPrompt excludes SKILL.md frontmatter metadata", () => {
  const prompt = buildSkillDocumentsPrompt([
    {
      name: "example",
      content:
        "---\nname: example\ndescription: Example skill\nlicense: MIT\ncompatibility: Node.js\nallowed-tools: Read Bash\nmetadata:\n  author: test\n  allow-implicit-invocation: false\n---\n# Example Skill\n\nUse these instructions.\n",
    },
  ]);

  assert.equal(prompt.includes("name: example"), true);
  assert.equal(prompt.includes("description: Example skill"), true);
  assert.equal(prompt.includes("license: MIT"), true);
  assert.equal(prompt.includes("compatibility: Node.js"), true);
  assert.equal(prompt.includes("allowed-tools: Read Bash"), true);
  assert.equal(prompt.includes("# Example Skill"), true);
  assert.equal(prompt.includes("Use these instructions."), true);
  assert.equal(prompt.includes("metadata:"), false);
  assert.equal(prompt.includes("author: test"), false);
  assert.equal(prompt.includes("allow-implicit-invocation"), false);
});

test("buildSkillDocumentsPrompt lists skill resources", () => {
  const skillDir = createTempDir("deepcode-skill-resources-");
  fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
  const skillPath = path.join(skillDir, "SKILL.md");
  fs.writeFileSync(skillPath, "# PDF Skill\n", "utf8");
  fs.writeFileSync(path.join(skillDir, "scripts", "extract.py"), "print('extract')\n", "utf8");
  fs.writeFileSync(path.join(skillDir, "scripts", "merge.py"), "print('merge')\n", "utf8");
  fs.writeFileSync(path.join(skillDir, "references", "pdf-spec-summary.md"), "# PDF Spec\n", "utf8");

  const prompt = buildSkillDocumentsPrompt([
    { name: "pdf", content: "# PDF Skill", path: skillPath, skillFilePath: skillPath },
  ]);

  assert.equal(prompt.includes(`<skill_content name="pdf" path="${skillPath}">`), true);
  assert.equal(prompt.includes("<skill_resources>"), true);
  assert.equal(prompt.includes("<file>scripts/extract.py</file>"), true);
  assert.equal(prompt.includes("<file>scripts/merge.py</file>"), true);
  assert.equal(prompt.includes("<file>references/pdf-spec-summary.md</file>"), true);
  assert.equal(prompt.includes("<file>SKILL.md</file>"), false);
});

test("buildSkillDocumentsPrompt caps large skill resource listings", () => {
  const skillDir = createTempDir("deepcode-skill-resource-cap-");
  const skillPath = path.join(skillDir, "SKILL.md");
  fs.writeFileSync(skillPath, "# Large Skill\n", "utf8");
  for (let index = 0; index < 55; index += 1) {
    fs.writeFileSync(path.join(skillDir, `file-${String(index).padStart(2, "0")}.txt`), "resource\n", "utf8");
  }

  const prompt = buildSkillDocumentsPrompt([
    { name: "large", content: "# Large Skill", path: skillPath, skillFilePath: skillPath },
  ]);

  assert.equal((prompt.match(/<file>/g) ?? []).length, 50);
  assert.equal(prompt.includes("<file>file-49.txt</file>"), true);
  assert.equal(prompt.includes("<file>file-50.txt</file>"), false);
  assert.equal(prompt.includes("Listing capped at 50 files and may be incomplete."), true);
});

test("buildSkillDocumentsPrompt excludes hidden and generated skill resources", () => {
  const skillDir = createTempDir("deepcode-skill-resource-exclusions-");
  fs.mkdirSync(path.join(skillDir, ".hidden"), { recursive: true });
  fs.mkdirSync(path.join(skillDir, "node_modules", "pkg"), { recursive: true });
  fs.mkdirSync(path.join(skillDir, "dist"), { recursive: true });
  const skillPath = path.join(skillDir, "SKILL.md");
  fs.writeFileSync(skillPath, "# Clean Skill\n", "utf8");
  fs.writeFileSync(path.join(skillDir, ".secret.txt"), "hidden\n", "utf8");
  fs.writeFileSync(path.join(skillDir, ".hidden", "file.txt"), "hidden\n", "utf8");
  fs.writeFileSync(path.join(skillDir, "node_modules", "pkg", "index.js"), "module.exports = {}\n", "utf8");
  fs.writeFileSync(path.join(skillDir, "dist", "bundle.js"), "bundle\n", "utf8");
  fs.writeFileSync(path.join(skillDir, "README.md"), "# Resource\n", "utf8");

  const prompt = buildSkillDocumentsPrompt([
    { name: "clean", content: "# Clean Skill", path: skillPath, skillFilePath: skillPath },
  ]);

  assert.equal(prompt.includes("<file>README.md</file>"), true);
  assert.equal(prompt.includes(".secret.txt"), false);
  assert.equal(prompt.includes(".hidden/file.txt"), false);
  assert.equal(prompt.includes("node_modules/pkg/index.js"), false);
  assert.equal(prompt.includes("dist/bundle.js"), false);
});

test("getSystemPrompt does not include current date guidance", () => {
  const now = new Date();
  const expected = `今天是${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日。随着对话的进行，时间在流逝。`;
  const prompt = getSystemPrompt("/tmp/project");
  assert.equal(prompt.includes(expected), false);
});

test("getRuntimeContext includes current date, model guidance, and additional working directories", () => {
  const now = new Date();
  const expectedDate = `今天是${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日。随着对话的进行，时间在流逝。`;
  const prompt = getRuntimeContext("/tmp/project", "deepseek-v4-pro", ["../shared", "/opt/project"]);
  assert.equal(prompt.includes(expectedDate), true);
  assert.equal(prompt.includes("当前LLM模型为deepseek-v4-pro，对话中可通过/model命令切换模型。"), true);
  assert.equal(prompt.includes("# Local Workspace Environment"), true);
  assert.equal(prompt.includes('"root path": "/tmp/project"'), true);
  assert.equal(prompt.includes('"additional working dirs"'), true);
  assert.equal(prompt.includes(JSON.stringify(path.resolve("/tmp/project", "../shared"))), true);
  assert.equal(prompt.includes(JSON.stringify(path.resolve("/tmp/project", "/opt/project"))), true);
  assert.equal(getRuntimeContext("/tmp/project").includes('"additional working dirs": []'), true);
  assert.equal(getRuntimeContext("/tmp/project", undefined, []).includes('"additional working dirs": []'), true);

  const { version } = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.equal(prompt.includes(`"harness": "deepcode@${version}"`), true);
  assert.match(prompt, /"system info": .*\n\s*"harness":/);
});

test("getSystemPrompt renders Read docs for non-multimodal models", () => {
  const prompt = getSystemPrompt("/tmp/project", { model: "deepseek-chat" });
  assert.equal(prompt.includes("This tool does not read image files"), true);
  assert.equal(prompt.includes("the contents are presented visually"), false);
});

test("runtime prompt assets live under templates", () => {
  assert.equal(fs.existsSync(path.join(repoRoot, "templates", "tools", "web-search.md")), true);
  assert.equal(fs.existsSync(path.join(repoRoot, "templates", "tools", "read.md.ejs")), true);
  assert.equal(fs.existsSync(path.join(repoRoot, "templates", "tools", "read-image.md.ejs")), true);
  assert.equal(fs.existsSync(path.join(repoRoot, "templates", "prompts", "init_command.md.ejs")), true);
  assert.equal(fs.existsSync(path.join(repoRoot, "templates", "tools", "read.md")), false);
  assert.equal(fs.existsSync(path.join(repoRoot, "docs", "tools")), false);
  assert.equal(fs.existsSync(path.join(repoRoot, "docs", "prompts")), false);
});

test("deepseek-flash uses native image tools unless multimodal is disabled", () => {
  for (const multimodal of ["default", "off"] as const) {
    const config = { model: "deepseek-flash", multimodal };
    const native = multimodal === "default";
    const names = getTools(config).map((tool) => tool.function.name);
    assert.equal(names.includes("ReadImage"), native);
    assert.equal(names.includes("UnderstandImage"), !native);
    const prompt = getSystemPrompt("/tmp/project", config);
    assert.equal(prompt.includes("## ReadImage"), native);
    assert.equal(prompt.includes("## UnderstandImage"), !native);
  }
});
