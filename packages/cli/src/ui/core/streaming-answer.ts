import { stripVTControlCharacters } from "node:util";
import wrapAnsi from "wrap-ansi";
import { renderMarkdown } from "../components/MessageView/markdown";

/** Parse before clipping so a fence or table header above the viewport still applies. */
export function renderStreamingAnswer(content: string, width: number, rows: number): string {
  if (rows < 1 || width < 2) return "";
  const source = stripVTControlCharacters(content).replace(/\r\n?/g, "\n").trimEnd();
  const rendered = renderMarkdown(source, Math.max(20, width - 4));
  return wrapAnsi(rendered, width, { hard: true, trim: false }).split("\n").slice(-rows).join("\n");
}
