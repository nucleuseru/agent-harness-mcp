import {
  Array as Arr,
  Context,
  Effect,
  Layer,
  Option,
  Predicate,
  PubSub,
  Result,
  Stream,
  String as Str,
} from "effect";

import { stripAnsi } from "../shared/ansi";

const MAX_ARG_SUMMARY_CHARS = 72;
const MAX_PREVIEW_CHARS = 100;

interface ToolStartEvent {
  readonly kind: "tool_start";
  readonly id: string;
  readonly tool: string;
  readonly argSummary: string;
  readonly sessionPrefix: string;
  readonly startedAtMs: number;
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

export type HarnessEvent = ToolStartEvent | ToolEndEvent | SessionActivityEvent | LogActivityEvent;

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

/** Extracts a clean single-line preview from tool output for the TUI activity timeline. */
export const summarizeToolOutput = (params: {
  readonly output: string;
  readonly isError: boolean;
}): string => {
  const firstLine = Arr.findFirst(
    Arr.map(Str.split("\n")(stripAnsi(params.output)), (line) => Str.trim(line)),
    (line) => line.length > 0,
  );
  if (Option.isNone(firstLine)) {
    return params.isError ? "Failed with empty output" : "Done";
  }
  return truncateInline(firstLine.value, MAX_PREVIEW_CHARS);
};
