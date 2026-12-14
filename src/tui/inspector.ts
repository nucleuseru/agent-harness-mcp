import { Array as Arr, Number as Num, Option, String as Str } from "effect";

import type { ToolDiffStat } from "../mcp/events";
import { style, truncatePlain, visibleLength } from "./ansi";
import { type ActivityItem, formatBytes, formatDurationMs, type TuiState } from "./state";

const formatToolTitle = (tool: string): string =>
  Arr.join(
    Arr.map(Str.split("_")(tool), (part) =>
      part.length === 0 ? "" : `${Str.toUpperCase(Str.slice(0, 1)(part))}${Str.slice(1)(part)}`,
    ),
    "",
  );

const formatDiffBadge = (diffStat: ToolDiffStat | undefined): string => {
  if (diffStat === undefined || (diffStat.added === 0 && diffStat.removed === 0)) {
    return "";
  }
  const parts: Array<string> = [];
  if (diffStat.added > 0) {
    parts.push(style.green(`+${diffStat.added}`));
  }
  if (diffStat.removed > 0) {
    parts.push(style.red(`-${diffStat.removed}`));
  }
  return `${Arr.join(parts, " ")} `;
};

const wrapPlainLines = (text: string, maxWidth: number): ReadonlyArray<string> => {
  const safeWidth = Math.max(8, maxWidth);
  const rawLines = Str.split("\n")(Str.replaceAll("\r\n", "\n")(text));
  const wrapped: Array<string> = [];
  for (const rawLine of rawLines) {
    if (rawLine.length <= safeWidth) {
      wrapped.push(rawLine);
      continue;
    }
    let offset = 0;
    while (offset < rawLine.length) {
      wrapped.push(Str.slice(offset, offset + safeWidth)(rawLine));
      offset += safeWidth;
    }
  }
  return wrapped;
};

const fitHeaderLine = (params: {
  readonly left: string;
  readonly rightCandidates: ReadonlyArray<string>;
  readonly width: number;
}): string => {
  const { left, rightCandidates, width } = params;
  const leftLen = visibleLength(left);
  for (const right of rightCandidates) {
    const rightLen = visibleLength(right);
    const paddedGap = width - leftLen - rightLen - 2;
    if (paddedGap >= 2) {
      return `${left}${Str.repeat(paddedGap)(" ")}${right}`;
    }
    const tightGap = width - leftLen - rightLen;
    if (tightGap >= 1) {
      return `${left}${Str.repeat(tightGap)(" ")}${right}`;
    }
  }
  return leftLen <= width ? left : truncatePlain({ text: left, maxWidth: width });
};

const renderInspectorHeader = (params: {
  readonly item: ActivityItem;
  readonly index: number;
  readonly total: number;
  readonly width: number;
}): ReadonlyArray<string> => {
  const { item, index, total, width } = params;
  const counter = `[${index + 1}/${total}]`;
  const rule = `  ${style.border(Str.repeat(Math.max(4, width - 4))("─"))}`;
  if (item.kind === "log") {
    const left = `  ${style.amber("!")} ${style.bold(`Log (${item.level})`)}`;
    return [fitHeaderLine({ left, rightCandidates: [style.subtle(counter)], width }), rule];
  }
  const dot = item.isError ? style.red("✗") : style.green("●");
  const title = formatToolTitle(item.tool);
  const diff = formatDiffBadge(item.diffStat);
  const metaPlain = `${formatDurationMs(item.durationMs)} · ${formatBytes(item.outputBytes)} · ${counter}`;
  const rightFull = `${diff}${style.subtle(metaPlain)}`;
  const rightLen = visibleLength(rightFull);
  const rawArgBudget = width - title.length - rightLen - 10;
  const argPart =
    item.argSummary.length > 0 && rawArgBudget >= 4
      ? `(${truncatePlain({ text: item.argSummary, maxWidth: rawArgBudget })})`
      : "";
  const left = `  ${dot} ${style.bold(title)}${style.muted(argPart)}`;
  const headerLine = fitHeaderLine({
    left,
    rightCandidates: [rightFull, style.subtle(metaPlain), style.subtle(counter)],
    width,
  });
  return [headerLine, rule];
};

const buildInspectorContent = (item: ActivityItem, width: number): ReadonlyArray<string> => {
  const contentWidth = Math.max(10, width - 4);
  if (item.kind === "log") {
    const lines = wrapPlainLines(item.message, contentWidth);
    return [
      `  ${style.accentBold("Message")}`,
      ...Arr.map(lines, (line) => `  ${style.text(line)}`),
    ];
  }
  const argsText =
    item.fullArgs !== undefined && item.fullArgs.length > 0
      ? item.fullArgs
      : item.argSummary.length > 0
        ? item.argSummary
        : "(none)";
  const outputText =
    item.fullOutput !== undefined && item.fullOutput.length > 0
      ? item.fullOutput
      : item.preview.length > 0
        ? item.preview
        : "(empty)";
  const argLines = wrapPlainLines(argsText, contentWidth);
  const outLines = wrapPlainLines(outputText, contentWidth);
  return [
    `  ${style.accentBold("Arguments")}`,
    ...Arr.map(argLines, (line) => `  ${style.muted(line)}`),
    "",
    `  ${style.accentBold("Output")}`,
    ...Arr.map(outLines, (line) => `  ${item.isError ? style.red(line) : style.text(line)}`),
  ];
};

/** Computes the maximum scroll offset for the currently inspected activity item. */
export const getInspectorMaxScrollOffset = (params: {
  readonly state: TuiState;
  readonly width: number;
  readonly bodyHeight: number;
}): number => {
  const { state, width, bodyHeight } = params;
  if (Option.isNone(state.selectedIndex) || state.items.length === 0) {
    return 0;
  }
  const index = Num.clamp(state.selectedIndex.value, {
    minimum: 0,
    maximum: state.items.length - 1,
  });
  const item = state.items[index];
  if (item === undefined) {
    return 0;
  }
  const headerHeight = 2;
  const contentHeight = Math.max(1, bodyHeight - headerHeight);
  const contentLines = buildInspectorContent(item, width);
  return Math.max(0, contentLines.length - contentHeight);
};

/** Renders the scrollable inspection drawer body for the selected activity item. */
export const renderInspectorBody = (params: {
  readonly state: TuiState;
  readonly width: number;
  readonly bodyHeight: number;
}): ReadonlyArray<string> => {
  const { state, width, bodyHeight } = params;
  if (Option.isNone(state.selectedIndex)) {
    return Arr.replicate("", bodyHeight);
  }
  const index = Num.clamp(state.selectedIndex.value, {
    minimum: 0,
    maximum: Math.max(0, state.items.length - 1),
  });
  const item = state.items[index];
  if (item === undefined) {
    return Arr.replicate("", bodyHeight);
  }
  const headerLines = renderInspectorHeader({
    item,
    index,
    total: state.items.length,
    width,
  });
  const contentHeight = Math.max(1, bodyHeight - headerLines.length);
  const contentLines = buildInspectorContent(item, width);
  const maxOffset = Math.max(0, contentLines.length - contentHeight);
  const offset = Num.clamp(state.inspectorScrollOffset, { minimum: 0, maximum: maxOffset });
  const visible = Arr.take(Arr.drop(contentLines, offset), contentHeight);
  const combined = [...headerLines, ...visible];
  while (combined.length < bodyHeight) {
    combined.push("");
  }
  return Arr.take(combined, bodyHeight);
};
