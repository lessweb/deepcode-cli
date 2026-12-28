import chalk from "chalk";

export const welcomeLogoLines = [
  "█████▙  ███████╮███████╮█████▙▖      ▟█████╮  ▂▟▙█▟▙▂   █████▙  ███████╮",
  "██╭──█▙╮██╭────╯██╭────╯██╭──██╮    ▟█╭────╯ ▟███████▙  ██╭──█▙╮██╭────╯",
  "██│  ██│█████╮  █████╮  █████▛╭╯    ██│     ▐█████████▌ ██│  ██│█████╮  ",
  "██│  █▛│██╭──╯  ██╭──╯  ██╭───╯     ▜█│      ▀███████▀  ██│  █▛│██╭──╯  ",
  "█████▛╭╯███████╮███████╮██│          ▜█████╮ ▟▛▀█▀█▀▜▙  █████▛╭╯███████╮",
  "╰─────╯ ╰──────╯╰──────╯╰─╯          ╰─────╯ ▀  ▀ ▀  ▀  ╰─────╯ ╰──────╯",
] as const;

// Letters use the HEX values from Lanhu's deep-3 v1 annotations. Dots mark shadows.
const palette: Record<string, string> = {
  ".": "#229ac3",
  A: "#6fead0",
  B: "#44e7e5",
  C: "#12c3dd",
  D: "#488be4",
  E: "#155599",
  F: "#1ac6df",
  G: "#66e6d3",
  H: "#4ad9de",
};

const colorRows = [
  "AAAAAA  AAAAAAA.AAAAAAA.AAAAAAA      AAAAAA.  EDFFFDE   AAAAAA  AAAAAAA.",
  "BB...BB.BB......BB......BB...BB.    BB...... GGFFFFFGG  BB...BB.BB......",
  "CC.  CC.CCCCC.  CCCCC.  CCCCCC..    CC.     FGFEFFFEFGF CC.  CC.CCCCC.  ",
  "DD.  DD.DD....  DD....  DD.....     DD.      HGHHHHHGH  DD.  DD.DD....  ",
  "EEEEEE..EEEEEEE.EEEEEEE.EE.          EEEEEE. GGGGGGGGG  EEEEEE..EEEEEEE.",
  "....... ...................          ....... F  F F  F  ....... ........",
];

export function renderWelcomeLogo(): string {
  return welcomeLogoLines
    .map((line, row) =>
      colorRows[row].replace(/(.)\1*/g, (run, key, start) => {
        const text = line.slice(start, start + run.length);
        return key === " " ? text : chalk.hex(palette[key])(text);
      })
    )
    .join("\n");
}
