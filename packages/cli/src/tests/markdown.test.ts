import { test } from "node:test";
import assert from "node:assert/strict";
import chalk from "chalk";
import stringWidth from "string-width";
import { renderStreamingAnswer } from "../ui/core/streaming-answer";
import { renderMarkdown, renderMarkdownSegments } from "../ui";

function stripAnsi(text: string): string {
  return text.replace(/\[[0-9;]*m/g, "");
}

function visualWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    width +=
      ch.length >= 2 ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffe6)
        ? 2
        : 1;
  }
  return width;
}

test("renderMarkdown returns empty string for empty input", () => {
  assert.equal(renderMarkdown(""), "");
});

test("renderMarkdown preserves heading text", () => {
  const result = stripAnsi(renderMarkdown("# Title"));
  assert.equal(result.includes("Title"), true);
  assert.equal(result.includes("#"), true);
});

test("renderMarkdown preserves code fences with language tag", () => {
  const result = stripAnsi(renderMarkdown("```js\nconsole.log(1);\n```"));
  assert.equal(result.includes("[js]"), true);
  assert.equal(result.includes("console.log(1);"), true);
});

test("renderMarkdown styles inline code without removing it", () => {
  const result = stripAnsi(renderMarkdown("Use `npm install` first."));
  assert.equal(result.includes("npm install"), true);
});

test("renderMarkdown preserves underscores inside inline code", () => {
  const source =
    "Use `redo_completed_tasks2_1min`, replace `execute_query` with `select_one`/`select_all`, and check `ocr_result`.";
  const result = stripAnsi(renderMarkdown(source));
  assert.equal(
    result,
    "Use redo_completed_tasks2_1min, replace execute_query with select_one/select_all, and check ocr_result."
  );
});

test("renderMarkdown preserves underscores in plain identifiers", () => {
  const result = stripAnsi(renderMarkdown("Check redo_completed_tasks2_1min and ocr_result values."));
  assert.equal(result, "Check redo_completed_tasks2_1min and ocr_result values.");
});

test("renderMarkdown keeps bullet markers", () => {
  const result = stripAnsi(renderMarkdown("- item one\n- item two"));
  assert.equal(result.includes("- item one"), true);
  assert.equal(result.includes("- item two"), true);
});

test("renderMarkdown handles plain text unchanged in stripped form", () => {
  const text = "hello world\nthis is a sentence";
  const result = stripAnsi(renderMarkdown(text));
  assert.equal(result, text);
});

test("renderMarkdownSegments renders CJK table cells within the requested width", () => {
  const table = [
    "| 编号 | 状态 | 任务 | 备注 |",
    "|---|---|---|---|",
    "| 1 | ✅ | 写代码 | 这是一个很长很长的中文备注用于验证表格在终端宽度不足时是否能够自动换行而不是溢出 |",
  ].join("\n");

  const segment = renderMarkdownSegments(table, 60).find((item) => item.kind === "table");
  assert.ok(segment);
  const lines = stripAnsi(segment.body).split("\n");
  assert.equal(lines[0].startsWith("┌"), true);
  assert.equal(lines.at(-1)?.startsWith("└"), true);
  assert.equal(
    lines.every((line) => visualWidth(line) <= 60),
    true
  );
  assert.equal(lines.length > 4, true);
});

test("renderMarkdown preserves empty table cells", () => {
  const result = stripAnsi(renderMarkdown("| A | B | C |\n|---|---|---|\n|x||z|", 80));
  const bodyRow = result.split("\n").find((line) => line.includes("x") && line.includes("z"));
  assert.ok(bodyRow);
  assert.equal((bodyRow.match(/│/g) ?? []).length, 4);
});

test("renderMarkdown keeps text separated from rendered table blocks", () => {
  const result = stripAnsi(renderMarkdown("Before\n| A | B |\n|---|---|\n| 1 | 2 |\nAfter", 40));
  assert.equal(result.includes("Before\n┌"), true);
  assert.equal(result.includes("┘\nAfter"), true);
});

test("renderMarkdown does not render tables inside code fences", () => {
  const result = stripAnsi(renderMarkdown("```md\n| A | B |\n|---|---|\n| 1 | 2 |\n```", 40));
  assert.equal(result.includes("| A | B |"), true);
  assert.equal(result.includes("┌"), false);
});

test("table cells render inline styles before measuring and wrapping in both previews and history", (t) => {
  const level = chalk.level;
  chalk.level = 1;
  t.after(() => {
    chalk.level = level;
  });
  const source = [
    "| 周期＼族 | 1 | 2 | 3 | 4 |",
    "|---|---|---|---|---|",
    "| **2** | 3 Li 锂 | 4 Be 铍 |  |  |",
    "| **7** | 87 Fr 钫 | 88 Ra 镭 | 89–103 锕系\\* | 104 Rf 𬬻 |",
  ].join("\n");
  const table = renderMarkdown(source, 32);
  assert.ok(table.includes(chalk.bold("2")));
  assert.ok(table.includes(chalk.bold("7")));
  assert.ok(!table.includes("**"));
  for (const text of ["Li", "Be", "89–103", "锕系*", "Rf", "𬬻"]) assert.ok(table.includes(text));
  assert.deepEqual([...new Set(table.split("\n").map((line) => stringWidth(line)))], [32]);
  assert.equal(renderStreamingAnswer(source, 36, 100), table);
  assert.equal(renderStreamingAnswer(source, 36, 4), table.split("\n").slice(-4).join("\n"));
});

test("bold text wraps within a cell without styling padding, borders or neighboring cells", (t) => {
  const level = chalk.level;
  chalk.level = 1;
  t.after(() => {
    chalk.level = level;
  });
  const table = renderMarkdown("| 字 | 号 |\n|---|---|\n| **甲乙丙丁** | 1 |", 11);
  assert.ok(table.includes("│" + chalk.bold("甲乙") + "│1   │"));
  assert.ok(table.includes("│" + chalk.bold("丙丁") + "│    │"));
});

test("escaped asterisks stay literal in prose and cells, with code left intact", () => {
  const source = "说明：\\* 镧系和锕系\\*，**加粗**，`\\*`。";
  assert.equal(stripAnsi(renderMarkdown(source)), "说明：* 镧系和锕系*，加粗，\\*。");
  const table = stripAnsi(renderMarkdown("| **系** | 标注 |\n|---|---|\n| 镧系\\* | `**1**` |", 40));
  assert.ok(table.includes("镧系*"));
  assert.ok(table.includes("**1**"));
});

test("a table too narrow for wide glyphs repeats the first column and preserves every cell", () => {
  const source = "| 族 | 1 | 2 | 3 | 4 |\n|---|---|---|---|---|\n| **七** | 钫 | 镭 | 锕 | 𬬻 |";
  const result = stripAnsi(renderMarkdown(source, 13));
  assert.equal(result.match(/七/g)?.length, 2);
  for (const symbol of ["钫", "镭", "锕", "𬬻"]) assert.equal(result.split(symbol).length, 2);
  for (const section of result.split("\n┌")) {
    const lines = (section.startsWith("┌") ? section : "┌" + section).split("\n");
    assert.ok(stringWidth(lines[0]) <= 13);
    assert.ok(lines.every((line) => stringWidth(line) === stringWidth(lines[0])));
  }
});
