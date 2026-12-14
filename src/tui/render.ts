import { Array as Arr, Number as Num, Option, String as Str } from "effect";

import type { ToolDiffStat } from "../mcp/events";
import {
  osc8Link,
  padRightVisible,
  SPINNER_FRAMES,
  style,
  truncatePlain,
  visibleLength,
} from "./ansi";
import { getInspectorMaxScrollOffset, renderInspectorBody } from "./inspector";
import {
  type ActiveToolCall,
  type ActivityItem,
  formatBytes,
  formatDurationMs,
  type TuiState,
} from "./state";

const MIN_COLS = 44;
const MIN_ROWS = 12;

const formatToolTitle = (tool: string): string =>
  Arr.join(
    Arr.map(Str.split("_")(tool), (part) =>
      part.length === 0 ? "" : `${Str.toUpperCase(Str.slice(0, 1)(part))}${Str.slice(1)(part)}`,
    ),
    "",
  );

const spinnerChar = (index: number): string => SPINNER_FRAMES[index % SPINNER_FRAMES.length] ?? "⠋";

const boxLine = (content: string, innerWidth: number): string =>
  `${style.border("│")} ${padRightVisible({ text: content, targetWidth: innerWidth })} ${style.border("│")}`;

const renderHeaderTop = (state: TuiState, width: number): string => {
  const modeLabel = state.readOnly ? "READ-ONLY" : "READ-WRITE";
  const sandboxSuffix = state.sandbox ? " · SANDBOX" : "";
  const badgeText = ` ${modeLabel}${sandboxSuffix} `;
  const styledBadge = state.readOnly ? style.amberBadge(badgeText) : style.greenBadge(badgeText);
  const titlePlain = " Agent Harness MCP ";
  const titleStyled = ` ${style.bold("Agent Harness MCP")} `;
  const fillCount = width - 4 - titlePlain.length - badgeText.length;
  if (fillCount >= 1) {
    return `${style.border("╭─")}${titleStyled}${style.border(Str.repeat(fillCount)("─"))}${styledBadge}${style.border("─╮")}`;
  }
  const compact = truncatePlain({ text: titlePlain, maxWidth: Math.max(4, width - 4) });
  const pad = Math.max(0, width - 4 - compact.length);
  return `${style.border("╭─")}${style.bold(compact)}${style.border(Str.repeat(pad)("─"))}${style.border("─╮")}`;
};

const renderWorkspaceRow = (state: TuiState, innerWidth: number): string => {
  const label = style.muted("Workspace ");
  const hasGit = Option.isSome(state.gitBranch);
  const dirtyPlain = hasGit && state.gitDirtyFiles > 0 ? ` *${state.gitDirtyFiles}` : "";
  const gitPlain = hasGit ? ` (${state.gitBranch.value}${dirtyPlain})` : "";
  const avail = Math.max(8, innerWidth - 10 - gitPlain.length);
  const cwdText = truncatePlain({ text: state.displayCwd, maxWidth: avail });
  const styledGit = hasGit
    ? dirtyPlain.length > 0
      ? `${style.subtle(` (${state.gitBranch.value}`)}${style.amber(dirtyPlain)}${style.subtle(")")}`
      : style.subtle(gitPlain)
    : "";
  return boxLine(`${label}${style.text(cwdText)}${styledGit}`, innerWidth);
};

const renderTunnelRow = (state: TuiState, innerWidth: number): string => {
  const label = style.muted("Tunnel    ");
  const avail = Math.max(10, innerWidth - 10);
  switch (state.tunnel.status) {
    case "starting": {
      const provider = state.tunnel.provider ?? "cloudflared";
      const text = truncatePlain({ text: `Starting ${provider} tunnel…`, maxWidth: avail - 2 });
      return boxLine(
        `${label}${style.amber(spinnerChar(state.spinnerIndex))} ${style.amber(text)}`,
        innerWidth,
      );
    }
    case "ready": {
      const displayUrl = truncatePlain({ text: state.tunnel.mcpUrl, maxWidth: avail - 2 });
      const linked = osc8Link({ url: state.tunnel.mcpUrl, label: style.cyanUnderline(displayUrl) });
      return boxLine(`${label}${style.green("●")} ${linked}`, innerWidth);
    }
    case "error": {
      const msg = truncatePlain({ text: state.tunnel.message, maxWidth: avail - 2 });
      return boxLine(`${label}${style.red("✗")} ${style.red(msg)}`, innerWidth);
    }
    case "disabled": {
      return boxLine(`${label}${style.subtle("disabled (--no-tunnel)")}`, innerWidth);
    }
  }
};

const renderLocalRow = (state: TuiState, innerWidth: number): string => {
  const label = style.muted("Local     ");
  const endpoint = state.mcpPath === "/" ? state.localUrl : `${state.localUrl}${state.mcpPath}`;
  const avail = Math.max(10, innerWidth - 10);
  const display = truncatePlain({ text: endpoint, maxWidth: avail });
  return boxLine(`${label}${style.subtle(display)}`, innerWidth);
};

const renderHeader = (state: TuiState, width: number): ReadonlyArray<string> => {
  const innerWidth = Math.max(20, width - 4);
  const bottom = `${style.border("╰")}${style.border(Str.repeat(width - 2)("─"))}${style.border("╯")}`;
  return [
    renderHeaderTop(state, width),
    renderWorkspaceRow(state, innerWidth),
    renderTunnelRow(state, innerWidth),
    renderLocalRow(state, innerWidth),
    bottom,
  ];
};

const formatDiffMeta = (diffStat: ToolDiffStat | undefined): string => {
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
  return `${Arr.join(parts, " ")} ${style.subtle("·")} `;
};

const fitRowWithRight = (params: {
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
  return left;
};

const renderCompletedTool = (params: {
  readonly item: Extract<ActivityItem, { readonly kind: "tool" }>;
  readonly width: number;
  readonly isSelected: boolean;
  readonly inBatchGroup: boolean;
}): ReadonlyArray<string> => {
  const { item, width, isSelected, inBatchGroup } = params;
  const prefix = isSelected
    ? `${style.accentBold("▸")} `
    : inBatchGroup
      ? `${style.border("│")} `
      : "  ";
  const subPrefix = inBatchGroup ? `${style.border("│")}   ` : "    ";
  const dot = item.isError ? style.red("✗") : style.green("●");
  const title = formatToolTitle(item.tool);
  const diffStyled = formatDiffMeta(item.diffStat);
  const metaPlain = `${formatDurationMs(item.durationMs)} · ${formatBytes(item.outputBytes)}`;
  const rightFull = `${diffStyled}${style.subtle(metaPlain)}`;
  const rightLen = visibleLength(rightFull);
  const rawArgBudget = width - title.length - rightLen - 12;
  const argPart =
    item.argSummary.length > 0 && rawArgBudget >= 4
      ? `(${truncatePlain({ text: item.argSummary, maxWidth: rawArgBudget })})`
      : "";
  const left = `${prefix}${dot} ${style.bold(title)}${style.muted(argPart)}`;
  const topLine = fitRowWithRight({
    left,
    rightCandidates: [rightFull, style.subtle(metaPlain)],
    width,
  });
  const previewBudget = Math.max(10, width - 8);
  const previewText = truncatePlain({ text: item.preview, maxWidth: previewBudget });
  const styledPreview = item.isError ? style.red(previewText) : style.muted(previewText);
  return [topLine, `${subPrefix}${style.subtle("⎿")} ${styledPreview}`, ""];
};

const renderLogItem = (
  item: Extract<ActivityItem, { readonly kind: "log" }>,
  width: number,
  isSelected: boolean,
): ReadonlyArray<string> => {
  const prefix = isSelected ? `${style.accentBold("▸")} ` : "  ";
  const badge =
    item.level === "Error" || item.level === "Fatal" ? style.red("!") : style.amber("!");
  const msg = truncatePlain({ text: item.message, maxWidth: Math.max(10, width - 8) });
  return [`${prefix}${badge} ${style.amber(msg)}`, ""];
};

const renderActiveTool = (
  active: ActiveToolCall,
  spinnerIdx: number,
  nowMs: number,
  width: number,
): ReadonlyArray<string> => {
  const inBatch = active.batchId !== undefined;
  const prefix = inBatch ? `${style.border("│")} ` : "  ";
  const subPrefix = inBatch ? `${style.border("│")}   ` : "    ";
  const elapsed = formatDurationMs(Math.max(0, nowMs - active.startedAtMs));
  const title = formatToolTitle(active.tool);
  const rawArgBudget = width - title.length - elapsed.length - 12;
  const argPart =
    active.argSummary.length > 0 && rawArgBudget >= 4
      ? `(${truncatePlain({ text: active.argSummary, maxWidth: rawArgBudget })})`
      : "";
  const left = `${prefix}${style.amber(spinnerChar(spinnerIdx))} ${style.accentBold(title)}${style.muted(argPart)}`;
  const topLine = fitRowWithRight({ left, rightCandidates: [style.amber(elapsed)], width });
  if (active.latestLine !== undefined && active.latestLine.length > 0) {
    const lineText = truncatePlain({ text: active.latestLine, maxWidth: Math.max(10, width - 8) });
    return [topLine, `${subPrefix}${style.subtle("⎿")} ${style.subtle(lineText)}`, ""];
  }
  return [topLine, ""];
};

const renderEmptyFeed = (
  state: TuiState,
  width: number,
  bodyHeight: number,
): ReadonlyArray<string> => {
  const maxText = Math.max(10, width - 4);
  const hint =
    state.tunnel.status === "ready"
      ? "Paste the Tunnel URL into your MCP client to connect."
      : state.tunnel.status === "starting"
        ? `Waiting for ${state.tunnel.provider ?? "cloudflared"} tunnel URL…`
        : "Connect your MCP client to the Local endpoint above.";
  const sub = "Tool calls, file edits, and bash commands will stream here live.";
  const lines: Array<string> = [
    "",
    `  ${style.bold(truncatePlain({ text: "Ready for MCP session", maxWidth: maxText }))}`,
    "",
    `  ${style.muted(truncatePlain({ text: hint, maxWidth: maxText }))}`,
    `  ${style.subtle(truncatePlain({ text: sub, maxWidth: maxText }))}`,
  ];
  while (lines.length < bodyHeight) {
    lines.push("");
  }
  return Arr.take(lines, bodyHeight);
};

const buildActivityLines = (state: TuiState, width: number): ReadonlyArray<string> => {
  const selectedIdx = Option.getOrUndefined(state.selectedIndex);
  const completed = Arr.flatMap(state.items, (item, index) => {
    const isSelected = selectedIdx === index;
    if (item.kind === "log") {
      return renderLogItem(item, width, isSelected);
    }
    const prev = state.items[index - 1];
    const next = state.items[index + 1];
    const inBatchGroup =
      item.batchId !== undefined &&
      ((prev?.kind === "tool" && prev.batchId === item.batchId) ||
        (next?.kind === "tool" && next.batchId === item.batchId) ||
        Arr.some(state.activeTools, (active) => active.batchId === item.batchId));
    return renderCompletedTool({ item, width, isSelected, inBatchGroup });
  });
  const running = Arr.flatMap(state.activeTools, (active) =>
    renderActiveTool(active, state.spinnerIndex, state.nowMs, width),
  );
  return [...completed, ...running];
};

const renderBody = (state: TuiState, width: number, bodyHeight: number): ReadonlyArray<string> => {
  if (state.inspecting && Option.isSome(state.selectedIndex)) {
    return renderInspectorBody({ state, width, bodyHeight });
  }
  if (state.items.length === 0 && state.activeTools.length === 0) {
    return renderEmptyFeed(state, width, bodyHeight);
  }
  const allLines = buildActivityLines(state, width);
  const maxOffset = Math.max(0, allLines.length - bodyHeight);
  const offset = Num.clamp(state.scrollOffset, { minimum: 0, maximum: maxOffset });
  const end = allLines.length - offset;
  const start = Math.max(0, end - bodyHeight);
  const visible = Arr.take(Arr.drop(allLines, start), end - start);
  const padded = [...visible];
  while (padded.length < bodyHeight) {
    padded.push("");
  }
  return padded;
};

const renderFooterLeft = (state: TuiState, maxWidth: number): string => {
  if (Option.isSome(state.toast) && state.nowMs < state.toast.value.expiresAtMs) {
    const toastText = truncatePlain({
      text: state.toast.value.text,
      maxWidth: Math.max(4, maxWidth - 2),
    });
    return `${style.green("✓")} ${style.green(toastText)}`;
  }
  const firstActive = state.activeTools[0];
  const statusPart =
    firstActive === undefined
      ? `${style.green("●")} ${style.text("Ready")}`
      : `${style.amber(spinnerChar(state.spinnerIndex))} ${style.amber(`Running ${formatToolTitle(firstActive.tool)}…`)}`;
  const statsParts: Array<string> = [
    `${state.stats.totalCalls} ${state.stats.totalCalls === 1 ? "tool" : "tools"}`,
  ];
  if (state.stats.editedCount > 0) {
    statsParts.push(
      `${state.stats.editedCount} ${state.stats.editedCount === 1 ? "edit" : "edits"}`,
    );
  }
  if (state.stats.commandCount > 0) {
    statsParts.push(
      `${state.stats.commandCount} ${state.stats.commandCount === 1 ? "command" : "commands"}`,
    );
  }
  if (state.stats.errorCount > 0) {
    statsParts.push(style.red(`${state.stats.errorCount} err`));
  }
  if (Option.isSome(state.activeSession)) {
    statsParts.push(`session ${state.activeSession.value}`);
  }
  while (statsParts.length > 0) {
    const candidate = `${statusPart} ${style.subtle("·")} ${style.muted(Arr.join(statsParts, " · "))}`;
    if (visibleLength(candidate) <= maxWidth) {
      return candidate;
    }
    statsParts.pop();
  }
  return statusPart;
};

const renderFooter = (state: TuiState, width: number): ReadonlyArray<string> => {
  const rule = style.border(Str.repeat(width)("─"));
  const left = renderFooterLeft(state, Math.max(10, width - 1));
  const hintsFull = state.inspecting
    ? "↑/↓ scroll · ←/→ item · esc close · q quit"
    : "↑/↓ scroll · enter inspect · c copy · l clear · q quit";
  const hintsCompact = state.inspecting
    ? "esc close · q quit"
    : "↑/↓ scroll · c copy · l clear · q quit";
  const leftLen = visibleLength(left);
  const chosenHints =
    leftLen + hintsFull.length + 4 <= width
      ? hintsFull
      : leftLen + hintsCompact.length + 4 <= width
        ? hintsCompact
        : undefined;
  const bar =
    chosenHints === undefined
      ? left
      : `${left}${Str.repeat(Math.max(2, width - leftLen - chosenHints.length - 2))(" ")}${style.subtle(chosenHints)}`;
  return [rule, ` ${bar}`];
};

const HEADER_HEIGHT = 5;
const FOOTER_HEIGHT = 2;

/** Computes the maximum scroll offset for the active TUI view (inspector or activity feed). */
export const getMaxScrollOffset = (state: TuiState): number => {
  const width = Math.max(MIN_COLS, state.cols);
  const height = Math.max(MIN_ROWS, state.rows);
  const bodyHeight = Math.max(3, height - HEADER_HEIGHT - FOOTER_HEIGHT - 1);
  if (state.inspecting && Option.isSome(state.selectedIndex)) {
    return getInspectorMaxScrollOffset({ state, width, bodyHeight });
  }
  if (state.items.length === 0 && state.activeTools.length === 0) {
    return 0;
  }
  const allLines = buildActivityLines(state, width);
  return Math.max(0, allLines.length - bodyHeight);
};

/** Renders a complete TUI frame for the given state. */
export const renderTuiFrame = (state: TuiState): string => {
  const width = Math.max(MIN_COLS, state.cols);
  const height = Math.max(MIN_ROWS, state.rows);
  const header = renderHeader(state, width);
  const footer = renderFooter(state, width);
  const bodyHeight = Math.max(3, height - header.length - footer.length - 1);
  const body = renderBody(state, width, bodyHeight);
  return Arr.join([...header, "", ...body, ...footer], "\n");
};
