import { Option, String as Str } from "effect";

const ESC = 0x1b;
const BEL = 0x07;
const BACKSLASH = 0x5c;
const LBRACKET = 0x5b;
const RBRACKET = 0x5d;
const LPAREN = 0x28;
const RPAREN = 0x29;
const ESC_CHAR = String.fromCodePoint(ESC);

const codeAt = (text: string, index: number): number | undefined =>
  Option.getOrUndefined(Str.codePointAt(text, index));

const skipCsiSequence = (text: string, start: number): number => {
  let index = start;
  while (index < text.length) {
    const code = codeAt(text, index);
    index += 1;
    if (code !== undefined && code >= 0x40 && code <= 0x7e) {
      return index;
    }
  }
  return index;
};

const skipOscSequence = (text: string, start: number): number => {
  let index = start;
  while (index < text.length) {
    const code = codeAt(text, index);
    if (code === BEL) {
      return index + 1;
    }
    if (code === ESC && codeAt(text, index + 1) === BACKSLASH) {
      return index + 2;
    }
    index += 1;
  }
  return index;
};

/** Strips ANSI CSI/SGR, OSC, and simple 2/3-byte escape sequences. */
/** @stability unstable */
export const stripAnsi = (text: string): string => {
  if (!Str.includes(ESC_CHAR)(text)) {
    return text;
  }
  let output = "";
  let index = 0;
  while (index < text.length) {
    if (codeAt(text, index) !== ESC) {
      output += text[index] ?? "";
      index += 1;
      continue;
    }
    const next = codeAt(text, index + 1);
    if (next === LBRACKET) {
      index = skipCsiSequence(text, index + 2);
    } else if (next === RBRACKET) {
      index = skipOscSequence(text, index + 2);
    } else if (next === LPAREN || next === RPAREN) {
      index += 3;
    } else {
      index += next === undefined ? 1 : 2;
    }
  }
  return output;
};
