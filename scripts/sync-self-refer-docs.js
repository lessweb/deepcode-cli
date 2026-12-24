import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(root, "packages/core/templates/skills/bundled/deepcode-self-refer/references");
const topics = [
  "quickstart",
  "configuration",
  "agents",
  "agent-skills",
  "agents-md",
  "plan-mode",
  "acp",
  "mcp",
  "permission",
  "notify",
  "statusline",
  "session-persistence",
  "architecture",
];

const sources = new Map([
  ["README.md", "README.md"],
  ["README_en.md", "README-en.md"],
]);
for (const topic of topics) {
  for (const suffix of [".md", "_en.md"]) {
    sources.set(topic + suffix, "docs/" + topic + suffix);
  }
}

// The installed skill has a flat references directory and no repository screenshots.
function render(source) {
  const text = readFileSync(join(root, source), "utf8").replaceAll("\r\n", "\n");
  if (source.startsWith("docs/")) return text;
  return text
    .replace(/^!\[[^\]]*\]\(resources\/[^)]+\)\n\n?/gm, "")
    .replaceAll("](README-en.md)", "](README_en.md)")
    .replaceAll("](docs/", "](");
}

function validateLinks(documents) {
  const errors = [];
  for (const [name, text] of documents) {
    // Check inline Markdown links outside fenced examples. Leave remote URLs alone.
    const prose = text.replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm, "");
    for (const [, target] of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(?:[a-z]+:|\/\/)/i.test(target)) continue;
      const [file, fragment] = target.split("#");
      const linked = documents.get(file.replace(/^\.\//, "") || name);
      if (linked === undefined || (fragment && !hasHeading(linked, fragment))) {
        errors.push(`${name}: broken link to ${target}`);
      }
    }
  }
  return errors;
}

function hasHeading(text, fragment) {
  return [...text.matchAll(/^#{1,6}\s+(.+)$/gm)].some(([, title]) => {
    const slug = title
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_ -]/gu, "")
      .replaceAll(" ", "-");
    return slug === fragment;
  });
}

function sync(check) {
  const documents = new Map();
  const changes = new Map();
  const errors = [];
  for (const [name, source] of sources) {
    const content = render(source);
    const path = join(output, name);
    const current = existsSync(path) ? readFileSync(path, "utf8").replaceAll("\r\n", "\n") : undefined;
    if (check && current === undefined) {
      errors.push(`${name}: missing`);
      continue;
    }
    documents.set(name, check ? current : content);
    if (current === content) continue;
    if (check) errors.push(`${name}: outdated`);
    else changes.set(name, content);
  }
  if (existsSync(output)) {
    for (const name of readdirSync(output)) {
      if (name.endsWith(".md") && !sources.has(name)) errors.push(`${name}: unexpected reference`);
    }
  }
  errors.push(...validateLinks(documents));
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
    return;
  }
  if (changes.size) mkdirSync(output, { recursive: true });
  for (const [name, content] of changes) {
    writeFileSync(join(output, name), content);
    console.log(`Updated ${name}`);
  }
  console.log(`Checked ${sources.size} references, updated ${changes.size}.`);
}

if (process.argv.length === 2) sync(false);
else if (process.argv.length === 3 && process.argv[2] === "--check") sync(true);
else throw new Error("Usage: node scripts/sync-self-refer-docs.js [--check]");
