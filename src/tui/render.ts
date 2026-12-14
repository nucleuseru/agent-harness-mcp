import { Array as Arr, Number as Num, Option, String as Str } from "effect";

import {
  osc8Link,
  padRightVisible,
  SPINNER_FRAMES,
  style,
  truncatePlain,
  visibleLength,
} from "./ansi";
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
  const gitPart = Option.isSome(state.gitBranch) ? ` (${state.gitBranch.value})` : "";
  const avail = Math.max(8, innerWidth - 10 - gitPart.length);
  const cwdText = truncatePlain({ text: state.displayCwd, maxWidth: avail });
  const styledGit = gitPart.length === 0 ? "" : style.subtle(gitPart);
  return boxLine(`${label}${style.text(cwdText)}${styledGit}`, innerWidth);
};

const renderTunnelRow = (state: TuiState, innerWidth: number): string => {
  const label = style.muted("Tunnel    ");
  const avail = Math.max(10, innerWidth - 10);
  switch (state.tunnel.status) {
    case "starting": {
      const text = truncatePlain({ text: "Starting cloudflared tunnel…", maxWidth: avail - 2 });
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

const renderCompletedTool = (
  item: Extract<ActivityItem, { readonly kind: "tool" }>,
  width: number,
): ReadonlyArray<string> => {
  const dot = item.isError ? style.red("✗") : style.green("●");
  const title = formatToolTitle(item.tool);
  const meta = `${formatDurationMs(item.durationMs)} · ${formatBytes(item.outputBytes)}`;
  const argBudget = Math.max(8, width - title.length - meta.length - 12);
  const argPart =
    item.argSummary.length > 0
      ? `(${truncatePlain({ text: item.argSummary, maxWidth: argBudget })})`
      : "";
  const left = `  ${dot} ${style.bold(title)}${style.muted(argPart)}`;
  const gap = Math.max(2, width - visibleLength(left) - meta.length - 2);
  const topLine = `${left}${Str.repeat(gap)(" ")}${style.subtle(meta)}`;
  const previewBudget = Math.max(10, width - 8);
  const previewText = truncatePlain({ text: item.preview, maxWidth: previewBudget });
  const styledPreview = item.isError ? style.red(previewText) : style.muted(previewText);
  return [topLine, `    ${style.subtle("⎿")} ${styledPreview}`, ""];
};

const renderLogItem = (
  item: Extract<ActivityItem, { readonly kind: "log" }>,
  width: number,
): ReadonlyArray<string> => {
  const badge =
    item.level === "Error" || item.level === "Fatal" ? style.red("!") : style.amber("!");
  const msg = truncatePlain({ text: item.message, maxWidth: Math.max(10, width - 8) });
  return [`  ${badge} ${style.amber(msg)}`, ""];
};

const renderActiveTool = (
  active: ActiveToolCall,
  spinnerIdx: number,
  nowMs: number,
  width: number,
): ReadonlyArray<string> => {
  const elapsed = formatDurationMs(Math.max(0, nowMs - active.startedAtMs));
  const title = formatToolTitle(active.tool);
  const argBudget = Math.max(8, width - title.length - elapsed.length - 12);
  const argPart =
    active.argSummary.length > 0
      ? `(${truncatePlain({ text: active.argSummary, maxWidth: argBudget })})`
      : "";
  const left = `  ${style.amber(spinnerChar(spinnerIdx))} ${style.accentBold(title)}${style.muted(argPart)}`;
  const gap = Math.max(2, width - visibleLength(left) - elapsed.length - 2);
  return [`${left}${Str.repeat(gap)(" ")}${style.amber(elapsed)}`, ""];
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
        ? "Waiting for cloudflared tunnel URL…"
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
  const completed = Arr.flatMap(state.items, (item) =>
    item.kind === "tool" ? renderCompletedTool(item, width) : renderLogItem(item, width),
  );
  const running = Arr.flatMap(state.activeTools, (active) =>
    renderActiveTool(active, state.spinnerIndex, state.nowMs, width),
  );
  return [...completed, ...running];
};

const renderBody = (state: TuiState, width: number, bodyHeight: number): ReadonlyArray<string> => {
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

const renderFooterLeft = (state: TuiState): string => {
  if (Option.isSome(state.toast) && state.nowMs < state.toast.value.expiresAtMs) {
    return `${style.green("✓")} ${style.green(state.toast.value.text)}`;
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
  return `${statusPart} ${style.subtle("·")} ${style.muted(Arr.join(statsParts, " · "))}`;
};

const renderFooter = (state: TuiState, width: number): ReadonlyArray<string> => {
  const rule = style.border(Str.repeat(width)("─"));
  const left = renderFooterLeft(state);
  const hintsPlain = "↑/↓ scroll · c copy · l clear · q quit";
  const leftLen = visibleLength(left);
  const showHints = leftLen + hintsPlain.length + 4 <= width;
  const bar = showHints
    ? `${left}${Str.repeat(Math.max(2, width - leftLen - hintsPlain.length - 2))(" ")}${style.subtle(hintsPlain)}`
    : left;
  return [rule, ` ${bar}`];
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
