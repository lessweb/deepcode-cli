import stringWidth from "string-width";
import { formatHomeRelativePath } from "./display-path";

const shortcuts = "? shortcuts";
const hints = `/ commands · ${shortcuts}`;
const hintSuffix = ` · ${hints}`;
const branchSeparator = " ⎇ ";
const agentPrefix = "🤖 ";
const graphemes = new Intl.Segmenter();

function singleLine(value: string): string {
  return value.replace(/[\p{Cc}\u2028\u2029]/gu, " ");
}

function truncateStart(value: string, width: number): string {
  if (stringWidth(value) <= width) return value;
  const segments = graphemes.segment(value);
  let start = value.length;
  let remaining = width - stringWidth("…");
  while (start > 0) {
    const part = segments.containing(start - 1)!;
    remaining -= stringWidth(part.segment);
    if (remaining < 0) break;
    start = part.index;
  }
  return "…" + value.slice(start);
}

export function formatPromptFooter(projectRoot: string, branch: string, width: number, agentName?: string): string {
  if (width < stringWidth(shortcuts)) return width >= 1 ? "?" : "";
  if (width < stringWidth(hints)) return shortcuts;
  const contextWidth = width - stringWidth(hintSuffix);
  if (contextWidth < 1) return hints;
  const prefix = agentName && contextWidth > stringWidth(agentPrefix) ? agentPrefix : "";
  const agent = agentName ? prefix + truncateStart(singleLine(agentName), contextWidth - stringWidth(prefix)) : "";
  const suffix = agent ? ` · ${agent}${hintSuffix}` : hintSuffix;
  const available = width - stringWidth(suffix);
  if (available < 1) return agent + hintSuffix;

  const cwd = singleLine(formatHomeRelativePath(projectRoot));
  const fields = available - stringWidth(branchSeparator);
  if (!branch || fields < 2) return truncateStart(cwd, available) + suffix;

  const name = singleLine(branch);
  // Split evenly and give any unused columns to the longer field.
  const cwdWidth = Math.min(stringWidth(cwd), Math.max(Math.ceil(fields / 2), fields - stringWidth(name)));
  return truncateStart(cwd, cwdWidth) + branchSeparator + truncateStart(name, fields - cwdWidth) + suffix;
}
