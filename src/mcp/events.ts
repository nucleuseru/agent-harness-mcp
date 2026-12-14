import {
  Array as Arr,
  Context,
  Effect,
  Layer,
  Option,
  Predicate,
  PubSub,
  Result,
  Schema,
  Stream,
  String as Str,
} from "effect";

import { stripAnsi } from "../shared/ansi";

const MAX_ARG_SUMMARY_CHARS = 72;
const MAX_PREVIEW_CHARS = 100;
const MAX_FULL_ARGS_CHARS = 8_192;
const MAX_FULL_OUTPUT_CHARS = 65_536;
const EXIT_CODE_LINE = /^Command exited with code (\d+)$/u;
const encodePrettyJson = Schema.encodeUnknownOption(
  Schema.fromJsonString(Schema.Unknown, { space: 2 }),
);

export interface ToolDiffStat {
  readonly added: number;
  readonly removed: number;
}

interface ToolStartEvent {
  readonly kind: "tool_start";
  readonly id: string;
  readonly tool: string;
  readonly argSummary: string;
  readonly sessionPrefix: string;
  readonly startedAtMs: number;
  readonly batchId?: string | undefined;
}

interface ToolProgressEvent {
  readonly kind: "tool_progress";
  readonly id: string;
  readonly line: string;
}

export interface ToolEndEvent {
  readonly kind: "tool_end";
  readonly id: string;
  readonly tool: string;
  readonly argSummary: string;
  readonly durationMs: number;
  readonly isError: boolean;
  readonly outputBytes: number;
  readonly preview: string;
  readonly mutated: boolean;
  readonly sessionPrefix: string;
  readonly endedAtMs: number;
  readonly batchId?: string | undefined;
  readonly fullArgs?: string | undefined;
  readonly fullOutput?: string | undefined;
  readonly diffStat?: ToolDiffStat | undefined;
}

interface SessionActivityEvent {
  readonly kind: "session_event";
  readonly sessionPrefix: string;
  readonly mcpMethod: string;
  readonly status: number;
  readonly durationMs: number;
}

interface LogActivityEvent {
  readonly kind: "log_event";
  readonly level: string;
  readonly message: string;
  readonly timestampMs: number;
}

export type HarnessEvent =
  | ToolStartEvent
  | ToolProgressEvent
  | ToolEndEvent
  | SessionActivityEvent
  | LogActivityEvent;

export interface HarnessEventBusService {
  readonly publish: (event: HarnessEvent) => Effect.Effect<boolean>;
  readonly events: Stream.Stream<HarnessEvent>;
}

/**
 * In-process event bus streaming live MCP tool calls, session activity, and warnings to the TUI.
 *
 * @stability unstable
 */
export class HarnessEventBus extends Context.Service<HarnessEventBus, HarnessEventBusService>()(
  "agent-harness-mcp/mcp/events/HarnessEventBus",
) {
  /** @stability unstable */
  static readonly make: Effect.Effect<HarnessEventBusService> = Effect.gen(function* () {
    const pubsub = yield* PubSub.unbounded<HarnessEvent>();
    return HarnessEventBus.of({
      publish: (event) => PubSub.publish(pubsub, event),
      events: Stream.fromPubSub(pubsub),
    });
  });

  /** @stability unstable */
  static readonly layer: Layer.Layer<HarnessEventBus> = Layer.effect(
    HarnessEventBus,
    HarnessEventBus.make,
  );
}

const truncateInline = (text: string, maxChars: number): string => {
  const compact = Arr.join(
    Arr.filter(Str.split(/\s+/u)(Str.trim(stripAnsi(text))), (part) => part.length > 0),
    " ",
  );
  if (compact.length <= maxChars) {
    return compact;
  }
  return `${Str.slice(0, maxChars - 1)(compact)}…`;
};

const capText = (text: string, maxChars: number): string =>
  text.length <= maxChars ? text : `${Str.slice(0, maxChars)(text)}\n…[truncated in TUI]`;

const readStringField = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key];
  return Predicate.isString(value) && Str.trim(value).length > 0 ? Str.trim(value) : undefined;
};

const summarizeCallList = (record: Record<string, unknown>): string | undefined => {
  const calls = record["calls"];
  if (!Arr.isArray(calls) || calls.length === 0) {
    return undefined;
  }
  const names = Arr.filterMap(calls, (entry) => {
    if (!Predicate.isObject(entry)) {
      return Result.failVoid;
    }
    const tool = (entry as Record<string, unknown>)["tool"];
    return Predicate.isString(tool) && tool.length > 0 ? Result.succeed(tool) : Result.failVoid;
  });
  const count = `${calls.length} call${calls.length === 1 ? "" : "s"}`;
  return names.length > 0 ? `${count}: ${Arr.join(names, ", ")}` : count;
};

const summarizeKnownFields = (record: Record<string, unknown>): string | undefined =>
  readStringField(record, "command") ??
  readStringField(record, "path") ??
  summarizeCallList(record);

/** Formats a compact Claude Code-style argument label for a tool invocation. */
export const summarizeToolArgs = (args: unknown): string => {
  if (!Predicate.isObject(args) || Arr.isArray(args)) {
    return "";
  }
  const summary = summarizeKnownFields(args as Record<string, unknown>);
  return summary === undefined ? "" : truncateInline(summary, MAX_ARG_SUMMARY_CHARS);
};

/** Formats full tool arguments for the TUI inspection drawer. */
export const formatFullToolArgs = (args: unknown): string => {
  if (args === undefined || args === null) {
    return "";
  }
  const encoded = Option.getOrElse(encodePrettyJson(args), () => `${args}`);
  return capText(encoded, MAX_FULL_ARGS_CHARS);
};

/** Caps full tool output for in-memory TUI inspection. */
export const formatFullToolOutput = (output: string): string =>
  capText(stripAnsi(output), MAX_FULL_OUTPUT_CHARS);

const countChangedLines = (oldText: string, newText: string): ToolDiffStat => {
  const oldLines = Str.split("\n")(Str.replaceAll("\r\n", "\n")(oldText));
  const newLines = Str.split("\n")(Str.replaceAll("\r\n", "\n")(newText));
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return {
    removed: oldLines.length - prefix - suffix,
    added: newLines.length - prefix - suffix,
  };
};

/** Computes compact `+added -removed` line statistics for `edit` and `write` calls. */
export const computeToolDiffStat = (params: {
  readonly tool: string;
  readonly args: unknown;
}): ToolDiffStat | undefined => {
  const { tool, args } = params;
  if (!Predicate.isObject(args) || Arr.isArray(args)) {
    return undefined;
  }
  const record = args as Record<string, unknown>;
  if (tool === "write") {
    const content = record["content"];
    if (!Predicate.isString(content)) {
      return undefined;
    }
    const lineCount = content.length === 0 ? 0 : Str.split("\n")(content).length;
    return { added: lineCount, removed: 0 };
  }
  if (tool === "edit") {
    const edits = record["edits"];
    if (!Arr.isArray(edits) || edits.length === 0) {
      return undefined;
    }
    let added = 0;
    let removed = 0;
    for (const entry of edits) {
      if (!Predicate.isObject(entry)) {
        continue;
      }
      const item = entry as Record<string, unknown>;
      if (Predicate.isString(item["oldText"]) && Predicate.isString(item["newText"])) {
        const delta = countChangedLines(item["oldText"], item["newText"]);
        added += delta.added;
        removed += delta.removed;
      }
    }
    return { added, removed };
  }
  return undefined;
};

const summarizeBashOutput = (lines: ReadonlyArray<string>, isError: boolean): string => {
  if (lines.length === 0) {
    return isError ? "Failed with empty output" : "Done";
  }
  const last = lines.at(-1) ?? "";
  const exitMatch = EXIT_CODE_LINE.exec(last);
  if (exitMatch !== null && lines.length > 1) {
    const exitCode = exitMatch[1] ?? "1";
    const meaningful = lines.at(-2) ?? last;
    const tag = ` [exit ${exitCode}]`;
    return `${truncateInline(meaningful, MAX_PREVIEW_CHARS - tag.length)}${tag}`;
  }
  return truncateInline(last, MAX_PREVIEW_CHARS);
};

/** Extracts a clean single-line preview from tool output for the TUI activity timeline. */
export const summarizeToolOutput = (params: {
  readonly output: string;
  readonly isError: boolean;
  readonly tool?: string | undefined;
}): string => {
  const nonEmpty = Arr.filter(
    Arr.map(Str.split("\n")(stripAnsi(params.output)), (line) => Str.trim(line)),
    (line) => line.length > 0,
  );
  if (params.tool === "bash") {
    return summarizeBashOutput(nonEmpty, params.isError);
  }
  const firstLine = nonEmpty[0];
  if (firstLine === undefined) {
    return params.isError ? "Failed with empty output" : "Done";
  }
  return truncateInline(firstLine, MAX_PREVIEW_CHARS);
};
