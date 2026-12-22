import chalk from "chalk";
import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";

/**
 * A rendered piece of markdown.  Consumers should use `wrap="truncate-end"` for
 * `table` segments and the default wrap mode for `text` segments so that Ink
 * never breaks box-drawing lines at cell boundary spaces.
 */
export type MarkdownSegment =
  | { kind: "text"; body: string }
  | { kind: "table"; body: string }
  | { kind: "code"; body: string; lang: string };

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Render markdown to a single string (backward-compatible). */
export function renderMarkdown(text: string, maxWidth?: number): string {
  return renderMarkdownSegments(text, maxWidth)
    .map((s) => s.body)
    .reduce((out, body) => {
      if (!out) return body;
      if (!body) return out;
      return out.endsWith("\n") || body.startsWith("\n") ? out + body : `${out}\n${body}`;
    }, "");
}

/** Render markdown, returning typed segments so the caller can choose the
    right `<Text wrap>` per segment. */
export function renderMarkdownSegments(text: string, maxWidth?: number): MarkdownSegment[] {
  if (!text) return [];

  const segments: MarkdownSegment[] = [];
  const fenceSegments = splitByFences(text);

  for (const seg of fenceSegments) {
    if (seg.kind === "code") {
      const langTag = seg.lang ? chalk.dim(`[${seg.lang}]`) + "\n" : "";
      segments.push({ kind: "code", body: langTag + chalk.cyan(seg.body), lang: seg.lang });
      continue;
    }
    const blocks = splitTableBlocks(seg.body);
    for (const b of blocks) {
      if (b.kind === "table") {
        segments.push({ kind: "table", body: renderTableBorder(b.rows, maxWidth) });
      } else {
        const body = b.body
          .split("\n")
          .map((line) => renderInlineLine(line))
          .join("\n");
        if (body) segments.push({ kind: "text", body });
      }
    }
  }

  return segments;
}

// ---------------------------------------------------------------------------
// Code fences
// ---------------------------------------------------------------------------

type FenceSegment = { kind: "text"; body: string } | { kind: "code"; lang: string; body: string };

function splitByFences(text: string): FenceSegment[] {
  const segments: FenceSegment[] = [];
  const lines = text.split(/\r?\n/);
  let buffer: string[] = [];
  let inFence = false;
  let fenceLang = "";
  let fenceBody: string[] = [];

  const flushText = () => {
    if (buffer.length > 0) {
      segments.push({ kind: "text", body: buffer.join("\n") });
      buffer = [];
    }
  };

  for (const line of lines) {
    const m = /^\s*```(\w*)\s*$/.exec(line);
    if (m) {
      if (!inFence) {
        flushText();
        inFence = true;
        fenceLang = m[1] ?? "";
        fenceBody = [];
      } else {
        segments.push({ kind: "code", lang: fenceLang, body: fenceBody.join("\n") });
        inFence = false;
      }
      continue;
    }
    (inFence ? fenceBody : buffer).push(line);
  }

  if (inFence) {
    segments.push({ kind: "code", lang: fenceLang, body: fenceBody.join("\n") });
  } else {
    flushText();
  }

  return segments;
}

// ---------------------------------------------------------------------------
// Table parsing
// ---------------------------------------------------------------------------

type TableBlock = { kind: "text"; body: string } | { kind: "table"; rows: string[][] };

function splitTableBlocks(text: string): TableBlock[] {
  const lines = text.split(/\r?\n/);
  const blocks: TableBlock[] = [];
  let buffer: string[] = [];
  let tableRows: string[][] = [];
  let inTable = false;

  const flushText = () => {
    if (buffer.length > 0) {
      blocks.push({ kind: "text", body: buffer.join("\n") });
      buffer = [];
    }
  };
  const flushTable = () => {
    if (tableRows.length >= 2) {
      blocks.push({ kind: "table", rows: tableRows });
    } else if (tableRows.length > 0) {
      buffer.push(...tableRows.map((r) => r.join(" | ")));
    }
    tableRows = [];
  };

  const sepRe = /^\|?\s*:?[-]{3,}:?\s*(\|\s*:?[-]{3,}:?\s*)*\|?\s*$/;
  const parseRow = (row: string) => {
    let body = row.trim();
    if (body.startsWith("|")) body = body.slice(1);
    if (body.endsWith("|")) body = body.slice(0, -1);
    return body.split("|").map((s) => s.trim());
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const nextTrimmed = (lines[i + 1] ?? "").trim();

    // skip separator line
    if (inTable && sepRe.test(trimmed) && tableRows.length === 1) continue;

    const isRow = /^\|.+\|$/.test(trimmed);
    const isHeader = isRow && i + 1 < lines.length && sepRe.test(nextTrimmed);

    if (isHeader && !inTable) {
      flushText();
      inTable = true;
      tableRows = [parseRow(trimmed)];
      continue;
    }

    if (isRow && inTable) {
      tableRows.push(parseRow(trimmed));
      continue;
    }

    if (inTable && !isRow) {
      flushTable();
      inTable = false;
    }
    buffer.push(line);
  }

  return inTable ? [...blocks, ...flushTableResult(tableRows)] : [...blocks, ...flushTextOnly(buffer, tableRows)];
}

function flushTableResult(rows: string[][]): TableBlock[] {
  if (rows.length >= 2) return [{ kind: "table", rows }];
  if (rows.length > 0) return [{ kind: "text", body: rows.map((r) => r.join(" | ")).join("\n") }];
  return [];
}

function flushTextOnly(buffer: string[], tableRows: string[][]): TableBlock[] {
  const result: TableBlock[] = [];
  if (buffer.length > 0) result.push({ kind: "text", body: buffer.join("\n") });
  if (tableRows.length >= 2) result.push({ kind: "table", rows: tableRows });
  else if (tableRows.length > 0) result.push({ kind: "text", body: tableRows.map((r) => r.join(" | ")).join("\n") });
  return result;
}

// ---------------------------------------------------------------------------
// Table rendering
// ---------------------------------------------------------------------------

function renderTableBorder(rows: string[][], maxWidth?: number): string {
  if (rows.length === 0) return "";

  const colCount = rows[0].length;
  const effectiveMax = maxWidth ?? 120;
  // Each column needs room for a wide glyph and its border. Keep the row label
  // visible in every section if even an unpadded table cannot fit.
  const maxColumns = Math.max(2, Math.floor((effectiveMax - 1) / 3));
  if (colCount > maxColumns) {
    const sections: string[] = [];
    for (let start = 1; start < colCount; start += maxColumns - 1) {
      const group = rows.map((row) => [row[0], ...row.slice(start, start + maxColumns - 1)]);
      sections.push(renderTableBorder(group, effectiveMax));
    }
    return sections.join("\n");
  }
  const normalizedRows = rows.map((row) => Array.from({ length: colCount }, (_, i) => renderInlineSpans(row[i] ?? "")));

  // Natural width per column, measured as terminal cells rather than UTF-16 units.
  const natural: number[] = Array.from({ length: colCount }, (_, i) => {
    const texts = normalizedRows.map((r) => r[i] ?? "");
    const maxLine = Math.max(4, ...texts.map((t) => stringWidth(t)));
    return maxLine;
  });

  // Keep minimums small so long CJK text or unbroken tokens can wrap by character.
  const minWidths: number[] = Array.from({ length: colCount }, (_, i) => {
    const headerWidth = stringWidth(normalizedRows[0]?.[i] ?? "");
    const labelColumn = natural[i] <= 12;
    const minReadable = labelColumn ? natural[i] : Math.max(4, Math.min(headerWidth, 12));
    return Math.min(natural[i], minReadable);
  });

  // Reclaim padding in dense tables before breaking short labels and numbers.
  const paddedWidth = minWidths.reduce((sum, width) => sum + Math.min(width, 6) + 3, 1);
  const padding = effectiveMax >= paddedWidth ? " " : "";
  const calcW = (cs: number[]) => cs.reduce((sum, w) => sum + w + 2 * padding.length + 1, 1);
  let colWidths: number[];
  const totalNatural = calcW(natural);
  const totalMin = calcW(minWidths);

  if (totalNatural <= effectiveMax) {
    // Content fits comfortably — use natural widths and grow to fill available space
    colWidths = [...natural];
    const slack = effectiveMax - totalNatural;
    if (slack > 0) {
      // Distribute slack proportionally to content columns (skip tiny label columns)
      const isLabel = colWidths.map((w) => w <= 8);
      const candidates = colWidths.map((w, i) => (isLabel[i] ? 0 : w));
      const totalWeight = candidates.reduce((a, b) => a + b, 0);
      if (totalWeight > 0) {
        for (let ci = 0; ci < colCount; ci++) {
          if (candidates[ci] > 0) {
            colWidths[ci] += Math.floor((slack * candidates[ci]) / totalWeight);
          }
        }
      }
    }
  } else if (totalMin >= effectiveMax) {
    colWidths = [...minWidths];
    while (calcW(colWidths) > effectiveMax && colWidths.some((w) => w > 2)) {
      // When widths tie, leave the extra space to the longer labels.
      const widest = colWidths.reduce((maxIdx, width, idx) => {
        if (width === colWidths[maxIdx]) return natural[idx] < natural[maxIdx] ? idx : maxIdx;
        return width > colWidths[maxIdx] ? idx : maxIdx;
      }, 0);
      colWidths[widest]--;
    }
  } else {
    // Need to compress — start from mins, share remaining budget proportionally
    const budget = effectiveMax - totalMin;
    const deficits = natural.map((n, i) => Math.max(0, n - minWidths[i]));
    const totalDeficit = deficits.reduce((a, b) => a + b, 0);
    colWidths = [...minWidths];
    if (totalDeficit > 0) {
      for (let ci = 0; ci < colCount; ci++) {
        colWidths[ci] += Math.floor((budget * deficits[ci]) / totalDeficit);
      }
    }
    // Distribute any leftover due to flooring
    let used = calcW(colWidths);
    const deficitByIdx = colWidths.map((w, i) => ({ i, gap: natural[i] - w }));
    deficitByIdx.sort((a, b) => b.gap - a.gap);
    for (const { i } of deficitByIdx) {
      if (used >= effectiveMax) break;
      if (colWidths[i] < natural[i]) {
        colWidths[i]++;
        used = calcW(colWidths);
      }
    }
  }

  // Wrap styled cells independently so an ANSI style never spills into a border or adjacent cell.
  const wrapped = normalizedRows.map((row) =>
    row.map((cell, i) =>
      stringWidth(cell) <= colWidths[i] ? [cell] : wrapAnsi(cell, colWidths[i], { hard: true }).split("\n")
    )
  );
  const heights = wrapped.map((wr) => Math.max(1, ...wr.map((lines) => lines.length)));

  const pad = (s: string, w: number) => s + " ".repeat(Math.max(0, w - stringWidth(s)));

  const edges = colWidths.map((w) => "─".repeat(w + 2 * padding.length));
  const sep = "├" + edges.join("┼") + "┤";
  const out: string[] = ["┌" + edges.join("┬") + "┐"];

  for (let ri = 0; ri < wrapped.length; ri++) {
    const h = heights[ri];
    for (let li = 0; li < h; li++) {
      const line = wrapped[ri].map((cellLines, ci) => padding + pad(cellLines[li] ?? "", colWidths[ci]) + padding);
      out.push("│" + line.join("│") + "│");
    }
    if (ri < rows.length - 1) out.push(sep);
  }

  out.push("└" + edges.join("┴") + "┘");
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Inline formatting (headings, lists, quotes, bold/italic/code)
// ---------------------------------------------------------------------------

function renderInlineLine(line: string): string {
  if (/^\s*<\/?proposed_plan>\s*$/.test(line)) return chalk.gray(line);

  const headingMatch = /^(\s*)(#{1,6})\s+(.*)$/.exec(line);
  if (headingMatch) {
    const [, lead, hashes, content] = headingMatch;
    const styled = hashes.length <= 2 ? chalk.bold.cyanBright(content) : chalk.bold.cyan(content);
    return `${lead}${chalk.dim(hashes)} ${styled}`;
  }

  const listMatch = /^(\s*)([-*+])\s+(.*)$/.exec(line);
  if (listMatch) {
    const [, lead, bullet, content] = listMatch;
    return `${lead}${chalk.yellow(bullet)} ${renderInlineSpans(content)}`;
  }

  const numListMatch = /^(\s*)(\d+\.)\s+(.*)$/.exec(line);
  if (numListMatch) {
    const [, lead, marker, content] = numListMatch;
    return `${lead}${chalk.yellow(marker)} ${renderInlineSpans(content)}`;
  }

  const quoteMatch = /^(\s*)>\s?(.*)$/.exec(line);
  if (quoteMatch) {
    const [, lead, content] = quoteMatch;
    return `${lead}${chalk.dim("│ ")}${chalk.italic(renderInlineSpans(content))}`;
  }

  return renderInlineSpans(line);
}

function renderInlineSpans(text: string): string {
  if (!text) return text;

  const parts: string[] = [];
  const codeRe = /`([^`]+)`/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = codeRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(renderEmphasisSpans(text.slice(lastIndex, match.index)));
    }
    parts.push(chalk.cyan(match[1] ?? ""));
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    parts.push(renderEmphasisSpans(text.slice(lastIndex)));
  }

  return parts.join("");
}

function renderEmphasisSpans(text: string): string {
  let result = text;
  result = result.replace(/(?<!\\)\*\*((?:\\.|[^*\\])+)\*\*/g, (_, inner) => chalk.bold(inner));
  result = result.replace(/(?<![\\*])\*((?:\\.|[^*\\])+)\*(?!\*)/g, (_, inner) => chalk.italic(inner));
  result = result.replace(/(?<![\p{L}\p{N}_])_([^_\n]+)_(?![\p{L}\p{N}_])/gu, (_, inner) => chalk.italic(inner));
  return result.replace(/\\\*/g, "*");
}
