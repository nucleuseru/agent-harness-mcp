import { Array as Arr, Option } from "effect";

import type { HarnessEvent, ToolEndEvent } from "../mcp/events";
import type { TunnelState } from "./tunnel";

const MAX_ACTIVITY_ITEMS = 250;

export interface ActiveToolCall {
  readonly id: string;
  readonly tool: string;
  readonly argSummary: string;
  readonly startedAtMs: number;
  readonly sessionPrefix: string;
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
  activeSession: Option.none(),
  activeTools: [],
  items: [],
  stats: INITIAL_STATS,
  scrollOffset: 0,
  spinnerIndex: 0,
  toast: Option.none(),
});

const appendActivity = (
  items: ReadonlyArray<ActivityItem>,
  next: ActivityItem,
): ReadonlyArray<ActivityItem> => {
  const updated = [...items, next];
  return updated.length > MAX_ACTIVITY_ITEMS
    ? Arr.drop(updated, updated.length - MAX_ACTIVITY_ITEMS)
    : updated;
};

const updateSession = (
  current: Option.Option<string>,
  sessionPrefix: string,
): Option.Option<string> =>
  sessionPrefix !== "none" && sessionPrefix.length > 0 ? Option.some(sessionPrefix) : current;

const isCommandTool = (tool: string): boolean => tool === "bash";

const applyToolEnd = (state: TuiState, event: ToolEndEvent): TuiState => {
  const isCommand = isCommandTool(event.tool);
  return {
    ...state,
    activeSession: updateSession(state.activeSession, event.sessionPrefix),
    activeTools: Arr.filter(state.activeTools, (item) => item.id !== event.id),
    items: appendActivity(state.items, {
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
    }),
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
          },
        ],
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
    case "log_event":
      return {
        ...state,
        items: appendActivity(state.items, {
          kind: "log",
          level: event.level,
          message: event.message,
          timestampMs: event.timestampMs,
        }),
      };
  }
};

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
