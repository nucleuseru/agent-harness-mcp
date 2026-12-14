import { Array as Arr, Number as Num, Option } from "effect";

import type { HarnessEvent, ToolDiffStat, ToolEndEvent } from "../mcp/events";
import type { TunnelState } from "./tunnel";

const MAX_ACTIVITY_ITEMS = 250;

export interface ActiveToolCall {
  readonly id: string;
  readonly tool: string;
  readonly argSummary: string;
  readonly startedAtMs: number;
  readonly sessionPrefix: string;
  readonly batchId?: string | undefined;
  readonly latestLine?: string | undefined;
}

export type ActivityItem =
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly tool: string;
      readonly argSummary: string;
      readonly durationMs: number;
      readonly isError: boolean;
      readonly outputBytes: number;
      readonly preview: string;
      readonly mutated: boolean;
      readonly endedAtMs: number;
      readonly batchId?: string | undefined;
      readonly fullArgs?: string | undefined;
      readonly fullOutput?: string | undefined;
      readonly diffStat?: ToolDiffStat | undefined;
    }
  | {
      readonly kind: "log";
      readonly level: string;
      readonly message: string;
      readonly timestampMs: number;
    };

interface TuiStats {
  readonly totalCalls: number;
  readonly errorCount: number;
  readonly editedCount: number;
  readonly commandCount: number;
}

export interface TuiState {
  readonly cwd: string;
  readonly displayCwd: string;
  readonly gitBranch: Option.Option<string>;
  readonly gitDirtyFiles: number;
  readonly readOnly: boolean;
  readonly sandbox: boolean;
  readonly localUrl: string;
  readonly mcpPath: `/${string}`;
  readonly tunnel: TunnelState;
  readonly activeSession: Option.Option<string>;
  readonly activeTools: ReadonlyArray<ActiveToolCall>;
  readonly items: ReadonlyArray<ActivityItem>;
  readonly stats: TuiStats;
  readonly scrollOffset: number;
  readonly selectedIndex: Option.Option<number>;
  readonly inspecting: boolean;
  readonly inspectorScrollOffset: number;
  readonly spinnerIndex: number;
  readonly nowMs: number;
  readonly toast: Option.Option<{ readonly text: string; readonly expiresAtMs: number }>;
  readonly cols: number;
  readonly rows: number;
}

const INITIAL_STATS: TuiStats = {
  totalCalls: 0,
  errorCount: 0,
  editedCount: 0,
  commandCount: 0,
};

export const makeInitialTuiState = (params: {
  readonly cwd: string;
  readonly displayCwd: string;
  readonly gitBranch: Option.Option<string>;
  readonly gitDirtyFiles?: number | undefined;
  readonly readOnly: boolean;
  readonly sandbox: boolean;
  readonly localUrl: string;
  readonly mcpPath: `/${string}`;
  readonly tunnel: TunnelState;
  readonly nowMs: number;
  readonly cols: number;
  readonly rows: number;
}): TuiState => ({
  ...params,
  gitDirtyFiles: params.gitDirtyFiles ?? 0,
  activeSession: Option.none(),
  activeTools: [],
  items: [],
  stats: INITIAL_STATS,
  scrollOffset: 0,
  selectedIndex: Option.none(),
  inspecting: false,
  inspectorScrollOffset: 0,
  spinnerIndex: 0,
  toast: Option.none(),
});

const appendActivity = (
  items: ReadonlyArray<ActivityItem>,
  next: ActivityItem,
): { readonly items: ReadonlyArray<ActivityItem>; readonly dropped: number } => {
  const updated = [...items, next];
  if (updated.length > MAX_ACTIVITY_ITEMS) {
    const dropped = updated.length - MAX_ACTIVITY_ITEMS;
    return { items: Arr.drop(updated, dropped), dropped };
  }
  return { items: updated, dropped: 0 };
};

const shiftSelection = (
  selectedIndex: Option.Option<number>,
  dropped: number,
): Option.Option<number> => {
  if (dropped === 0 || Option.isNone(selectedIndex)) {
    return selectedIndex;
  }
  const next = selectedIndex.value - dropped;
  return next >= 0 ? Option.some(next) : Option.none();
};

const updateSession = (
  current: Option.Option<string>,
  sessionPrefix: string,
): Option.Option<string> =>
  sessionPrefix !== "none" && sessionPrefix.length > 0 ? Option.some(sessionPrefix) : current;

const isCommandTool = (tool: string): boolean => tool === "bash";

const applyToolEnd = (state: TuiState, event: ToolEndEvent): TuiState => {
  const isCommand = isCommandTool(event.tool);
  const appended = appendActivity(state.items, {
    kind: "tool",
    id: event.id,
    tool: event.tool,
    argSummary: event.argSummary,
    durationMs: event.durationMs,
    isError: event.isError,
    outputBytes: event.outputBytes,
    preview: event.preview,
    mutated: event.mutated,
    endedAtMs: event.endedAtMs,
    batchId: event.batchId,
    fullArgs: event.fullArgs,
    fullOutput: event.fullOutput,
    diffStat: event.diffStat,
  });
  const selectedIndex = shiftSelection(state.selectedIndex, appended.dropped);
  return {
    ...state,
    activeSession: updateSession(state.activeSession, event.sessionPrefix),
    activeTools: Arr.filter(state.activeTools, (item) => item.id !== event.id),
    items: appended.items,
    selectedIndex,
    inspecting: state.inspecting && Option.isSome(selectedIndex),
    stats: {
      totalCalls: state.stats.totalCalls + 1,
      errorCount: state.stats.errorCount + (event.isError ? 1 : 0),
      editedCount: state.stats.editedCount + (event.mutated && !isCommand ? 1 : 0),
      commandCount: state.stats.commandCount + (isCommand ? 1 : 0),
    },
    scrollOffset: state.scrollOffset === 0 ? 0 : state.scrollOffset + 2,
  };
};

/** Pure state reducer applying a live `HarnessEvent` to `TuiState`. */
export const applyHarnessEvent = (params: {
  readonly state: TuiState;
  readonly event: HarnessEvent;
}): TuiState => {
  const { state, event } = params;
  switch (event.kind) {
    case "tool_start":
      if (event.tool === "batch") {
        return {
          ...state,
          activeSession: updateSession(state.activeSession, event.sessionPrefix),
        };
      }
      return {
        ...state,
        activeSession: updateSession(state.activeSession, event.sessionPrefix),
        activeTools: [
          ...state.activeTools,
          {
            id: event.id,
            tool: event.tool,
            argSummary: event.argSummary,
            startedAtMs: event.startedAtMs,
            sessionPrefix: event.sessionPrefix,
            batchId: event.batchId,
          },
        ],
      };
    case "tool_progress":
      return {
        ...state,
        activeTools: Arr.map(state.activeTools, (item) =>
          item.id === event.id ? { ...item, latestLine: event.line } : item,
        ),
      };
    case "tool_end":
      if (event.tool === "batch") {
        return {
          ...state,
          activeSession: updateSession(state.activeSession, event.sessionPrefix),
        };
      }
      return applyToolEnd(state, event);
    case "session_event":
      return {
        ...state,
        activeSession: updateSession(state.activeSession, event.sessionPrefix),
      };
    case "log_event": {
      const appended = appendActivity(state.items, {
        kind: "log",
        level: event.level,
        message: event.message,
        timestampMs: event.timestampMs,
      });
      const selectedIndex = shiftSelection(state.selectedIndex, appended.dropped);
      return {
        ...state,
        items: appended.items,
        selectedIndex,
        inspecting: state.inspecting && Option.isSome(selectedIndex),
      };
    }
  }
};

/** Toggles the TUI inspection drawer for the currently selected (or latest) activity item. */
export const toggleInspect = (state: TuiState): TuiState => {
  if (state.inspecting) {
    return { ...state, inspecting: false, inspectorScrollOffset: 0 };
  }
  if (state.items.length === 0) {
    return state;
  }
  const index = Option.isSome(state.selectedIndex)
    ? Num.clamp(state.selectedIndex.value, { minimum: 0, maximum: state.items.length - 1 })
    : state.items.length - 1;
  return {
    ...state,
    selectedIndex: Option.some(index),
    inspecting: true,
    inspectorScrollOffset: 0,
  };
};

/** Closes the inspection drawer if open, otherwise clears any active item selection. */
export const closeInspect = (state: TuiState): TuiState =>
  state.inspecting
    ? { ...state, inspecting: false, inspectorScrollOffset: 0 }
    : { ...state, selectedIndex: Option.none() };

/** Moves the selected activity item by `delta` (`-1` previous, `+1` next). */
export const stepSelection = (params: {
  readonly state: TuiState;
  readonly delta: number;
}): TuiState => {
  const { state, delta } = params;
  if (state.items.length === 0) {
    return state;
  }
  const lastIdx = state.items.length - 1;
  const base = Option.isSome(state.selectedIndex) ? state.selectedIndex.value : lastIdx;
  const next = Num.clamp(base + delta, { minimum: 0, maximum: lastIdx });
  return {
    ...state,
    selectedIndex: Option.some(next),
    inspectorScrollOffset: 0,
  };
};

/** Scrolls either the inspection drawer (when open) or the activity feed. */
export const scrollTui = (params: {
  readonly state: TuiState;
  readonly delta: number;
  readonly maxOffset?: number | undefined;
}): TuiState => {
  const { state, delta, maxOffset } = params;
  const clamp = (value: number): number =>
    maxOffset === undefined
      ? Math.max(0, value)
      : Num.clamp(value, { minimum: 0, maximum: Math.max(0, maxOffset) });
  if (state.inspecting) {
    const base = clamp(state.inspectorScrollOffset);
    return {
      ...state,
      inspectorScrollOffset: clamp(base + delta),
    };
  }
  const base = clamp(state.scrollOffset);
  return {
    ...state,
    scrollOffset: clamp(base - delta),
  };
};

/** Clears the activity feed and resets scroll/inspection state. */
export const clearActivity = (state: TuiState): TuiState => ({
  ...state,
  items: [],
  scrollOffset: 0,
  selectedIndex: Option.none(),
  inspecting: false,
  inspectorScrollOffset: 0,
});

/** Returns the best MCP URL to copy (public tunnel URL when ready, else local endpoint). */
export const copyableMcpUrl = (state: TuiState): string =>
  state.tunnel.status === "ready"
    ? state.tunnel.mcpUrl
    : state.mcpPath === "/"
      ? state.localUrl
      : `${state.localUrl}${state.mcpPath}`;

/** Formats milliseconds into a compact human-readable duration (`12ms`, `1.4s`). */
export const formatDurationMs = (ms: number): string =>
  ms < 1000 ? `${Math.max(0, Math.round(ms))}ms` : `${(ms / 1000).toFixed(1)}s`;

/** Formats byte size into a compact human-readable string (`840B`, `4.2KB`). */
export const formatBytes = (bytes: number): string => {
  if (bytes < 1024) {
    return `${Math.max(0, Math.round(bytes))}B`;
  }
  return `${(bytes / 1024).toFixed(1)}KB`;
};
