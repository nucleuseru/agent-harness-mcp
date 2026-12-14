import { String as Str } from "effect";

import { stripAnsi } from "../shared/ansi";

const ESC = "\u001B";
const RESET = `${ESC}[0m`;

export const ALT_SCREEN_ENTER = `${ESC}[?1049h`;
export const ALT_SCREEN_EXIT = `${ESC}[?1049l`;
export const CURSOR_HIDE = `${ESC}[?25l`;
export const CURSOR_SHOW = `${ESC}[?25h`;
export const CURSOR_HOME = `${ESC}[H`;
export const CLEAR_SCREEN = `${ESC}[2J`;
export const SYNC_START = `${ESC}[?2026h`;
export const SYNC_END = `${ESC}[?2026l`;

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

const sgr =
  (code: string) =>
  (text: string): string =>
    `${ESC}[${code}m${text}${RESET}`;

/** Muted slate terminal palette. */
export const style = {
  bold: sgr("1"),
  accentBold: sgr("1;38;2;96;165;250"),
  green: sgr("38;2;74;222;128"),
  amber: sgr("38;2;251;191;36"),
  red: sgr("38;2;248;113;113"),
  cyanUnderline: sgr("4;38;2;56;189;248"),
  muted: sgr("38;2;148;163;184"),
  subtle: sgr("38;2;100;116;139"),
  border: sgr("38;2;71;85;105"),
  text: sgr("38;2;226;232;240"),
  greenBadge: sgr("1;38;2;74;222;128"),
  amberBadge: sgr("1;38;2;251;191;36"),
} as const;

/** Returns visible character length ignoring ANSI escape sequences. */
export const visibleLength = (text: string): number => stripAnsi(text).length;

/** Truncates a plain text string to fit within `maxWidth` columns. */
export const truncatePlain = (params: {
  readonly text: string;
  readonly maxWidth: number;
}): string => {
  const { text, maxWidth } = params;
  if (maxWidth <= 0) {
    return "";
  }
  if (text.length <= maxWidth) {
    return text;
  }
  if (maxWidth === 1) {
    return "…";
  }
  return `${Str.slice(0, maxWidth - 1)(text)}…`;
};

/** Pads a styled string on the right with spaces to reach `targetWidth` visible columns. */
export const padRightVisible = (params: {
  readonly text: string;
  readonly targetWidth: number;
}): string => {
  const len = visibleLength(params.text);
  if (len >= params.targetWidth) {
    return params.text;
  }
  return `${params.text}${Str.repeat(params.targetWidth - len)(" ")}`;
};

/** Creates an OSC 8 clickable terminal hyperlink when supported by the terminal emulator. */
export const osc8Link = (params: { readonly url: string; readonly label: string }): string =>
  `${ESC}]8;;${params.url}${ESC}\\${params.label}${ESC}]8;;${ESC}\\`;

/** Creates an OSC 52 sequence to copy UTF-8 text directly to the terminal clipboard. */
export const osc52Copy = (text: string): string => {
  const encoded = Buffer.from(text, "utf8").toString("base64");
  return `${ESC}]52;c;${encoded}\u0007`;
};
