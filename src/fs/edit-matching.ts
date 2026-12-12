import { Array as Arr, Option, Order, String as Str } from "effect";

export interface SingleEditSpec {
  readonly oldText: string;
  readonly newText: string;
}

export interface MatchedReplacement {
  readonly editIndex: number;
  readonly start: number;
  readonly end: number;
  readonly newText: string;
}

export interface TextSpan {
  readonly start: number;
  readonly end: number;
}

export type MatchOutcome =
  | { readonly kind: "found"; readonly span: TextSpan }
  | { readonly kind: "not_found" }
  | { readonly kind: "ambiguous" };

interface IndexedLine {
  readonly trimmed: string;
  readonly start: number;
  readonly end: number;
  readonly hasNewline: boolean;
}

const indexLines = (text: string): ReadonlyArray<IndexedLine> => {
  const rawLines = Str.split("\n")(text);
  const indexed: Array<IndexedLine> = [];
  let offset = 0;
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index] ?? "";
    const hasNewline = index < rawLines.length - 1;
    const end = offset + line.length;
    indexed.push({ trimmed: Str.trim(line), start: offset, end, hasNewline });
    offset = end + (hasNewline ? 1 : 0);
  }
  return indexed;
};

const matchExact = (baseLf: string, oldLf: string): MatchOutcome => {
  const firstIdx = Str.indexOf(oldLf)(baseLf);
  if (Option.isNone(firstIdx)) {
    return { kind: "not_found" };
  }
  if (Option.isSome(Str.indexOf(oldLf, firstIdx.value + 1)(baseLf))) {
    return { kind: "ambiguous" };
  }
  return {
    kind: "found",
    span: { start: firstIdx.value, end: firstIdx.value + oldLf.length },
  };
};

const blockMatchesAt = (
  baseLines: ReadonlyArray<IndexedLine>,
  startIndex: number,
  targetLines: ReadonlyArray<string>,
  requireTrailingNewline: boolean,
): boolean => {
  for (let offset = 0; offset < targetLines.length; offset += 1) {
    if (baseLines[startIndex + offset]?.trimmed !== targetLines[offset]) {
      return false;
    }
  }
  const lastLine = baseLines[startIndex + targetLines.length - 1];
  return lastLine !== undefined && (!requireTrailingNewline || lastLine.hasNewline);
};

const matchTrimmedBlock = (baseLf: string, oldLf: string): MatchOutcome => {
  const trailingNewline = Str.endsWith("\n")(oldLf);
  const rawOldLines = Str.split("\n")(oldLf);
  const targetLines = Arr.map(trailingNewline ? rawOldLines.slice(0, -1) : rawOldLines, Str.trim);
  if (targetLines.length === 0 || Arr.every(targetLines, (line) => line.length === 0)) {
    return { kind: "not_found" };
  }

  const baseLines = indexLines(baseLf);
  const matches: Array<TextSpan> = [];
  for (let index = 0; index <= baseLines.length - targetLines.length; index += 1) {
    if (!blockMatchesAt(baseLines, index, targetLines, trailingNewline)) {
      continue;
    }
    const first = baseLines[index];
    const last = baseLines[index + targetLines.length - 1];
    if (first !== undefined && last !== undefined) {
      matches.push({ start: first.start, end: last.end + (trailingNewline ? 1 : 0) });
      if (matches.length > 1) {
        return { kind: "ambiguous" };
      }
    }
  }

  const only = matches[0];
  return only === undefined ? { kind: "not_found" } : { kind: "found", span: only };
};

/**
 * Resolves `oldLf` in `baseLf` using exact unique matching first, falling back to a unique
 * whitespace-trimmed line-block match when no exact occurrence exists.
 *
 * @stability unstable
 */
export const findUniqueEditSpan = (input: {
  readonly baseLf: string;
  readonly oldLf: string;
}): MatchOutcome => {
  const exact = matchExact(input.baseLf, input.oldLf);
  return exact.kind === "not_found" ? matchTrimmedBlock(input.baseLf, input.oldLf) : exact;
};

const byMatchStart: Order.Order<MatchedReplacement> = Order.mapInput(
  Order.Number,
  (match) => match.start,
);

export const normalizeLf = (text: string): string =>
  Str.replaceAll("\r", "\n")(Str.replaceAll("\r\n", "\n")(text));

const splitBom = (text: string): { readonly bom: string; readonly body: string } =>
  Str.startsWith("\uFEFF")(text)
    ? { bom: "\uFEFF", body: Str.slice(1)(text) }
    : { bom: "", body: text };

const collectSortedMatches = (
  displayPath: string,
  baseLf: string,
  edits: ReadonlyArray<SingleEditSpec>,
):
  | { readonly ok: true; readonly sorted: ReadonlyArray<MatchedReplacement> }
  | { readonly ok: false; readonly message: string } => {
  const matches: Array<MatchedReplacement> = [];
  for (const [index, edit] of edits.entries()) {
    const oldLf = normalizeLf(edit.oldText);
    if (oldLf.length === 0) {
      return {
        ok: false,
        message: `File '${displayPath}' edits[${index}].oldText must not be empty`,
      };
    }
    const match = findUniqueEditSpan({ baseLf, oldLf });
    if (match.kind === "not_found") {
      return {
        ok: false,
        message: `Could not find exact or trimmed-line match for '${displayPath}' edits[${index}]`,
      };
    }
    if (match.kind === "ambiguous") {
      return {
        ok: false,
        message: `Found multiple occurrences for '${displayPath}' edits[${index}]; provide more surrounding context`,
      };
    }
    matches.push({
      editIndex: index,
      start: match.span.start,
      end: match.span.end,
      newText: normalizeLf(edit.newText),
    });
  }
  const sorted = Arr.sort(matches, byMatchStart);
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    if (prev !== undefined && curr !== undefined && prev.end > curr.start) {
      return {
        ok: false,
        message: `Edits ${prev.editIndex} and ${curr.editIndex} overlap in '${displayPath}'`,
      };
    }
  }
  return { ok: true, sorted };
};

export const applyReplacementsToText = (input: {
  readonly displayPath: string;
  readonly originalText: string;
  readonly edits: ReadonlyArray<SingleEditSpec>;
}):
  | {
      readonly ok: true;
      readonly nextText: string;
      readonly baseLf: string;
      readonly nextLf: string;
    }
  | { readonly ok: false; readonly message: string } => {
  const { displayPath, originalText, edits } = input;
  if (edits.length === 0) {
    return { ok: false, message: `File '${displayPath}' must have at least one edit` };
  }
  const { bom, body } = splitBom(originalText);
  const usesCrlf = Str.includes("\r\n")(body);
  const baseLf = normalizeLf(body);
  const collected = collectSortedMatches(displayPath, baseLf, edits);
  if (!collected.ok) {
    return collected;
  }

  let nextLf = baseLf;
  for (let i = collected.sorted.length - 1; i >= 0; i -= 1) {
    const match = collected.sorted[i];
    if (match !== undefined) {
      nextLf = `${Str.slice(0, match.start)(nextLf)}${match.newText}${Str.slice(match.end)(nextLf)}`;
    }
  }
  if (nextLf === baseLf) {
    return { ok: false, message: `No changes produced for '${displayPath}'` };
  }
  const restored = usesCrlf ? Str.replaceAll("\n", "\r\n")(nextLf) : nextLf;
  return { ok: true, nextText: `${bom}${restored}`, baseLf, nextLf };
};
