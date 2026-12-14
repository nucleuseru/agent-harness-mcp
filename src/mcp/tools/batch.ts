import {
  Array as Arr,
  Context,
  Duration,
  Effect,
  Option,
  Predicate,
  Record as Rec,
  Result,
  Schema,
  Stream,
  String as Str,
} from "effect";
import { Tool, Toolkit } from "effect/ai";

import { formatUnknownError } from "../../shared/errors";
import { CurrentBatchId, InsideBatch, ToolMiddleware } from "../middleware/tool-middleware";
import { MultimodalResult, type MultimodalResultType, ToolExecutionError } from "./shared";

const MAX_BATCH_CALLS = 12;
const PARALLEL_READ_CONCURRENCY = 4;

const BatchCallSpec = Schema.Struct({
  id: Schema.optional(
    Schema.String.annotate({ description: "Optional label for this step in the batch output" }),
  ),
  tool: Schema.String.annotate({
    description: "Name of a registered harness tool to invoke (cannot be 'batch')",
  }),
  arguments: Schema.optional(
    Schema.Record(Schema.String, Schema.Unknown).annotate({
      description: "Exact argument object matching the target tool's parameter schema",
    }),
  ),
});

const BatchParams = Schema.Struct({
  mode: Schema.optional(
    Schema.Literals(["sequential", "parallel"]).annotate({
      description:
        "Execution mode: 'sequential' (default) runs steps in order; 'parallel' runs consecutive read-only steps concurrently while serializing mutating steps",
    }),
  ),
  stopOnError: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Stop executing remaining steps after the first failure (defaults to true in sequential mode, false in parallel mode)",
    }),
  ),
  calls: Schema.Array(BatchCallSpec).annotate({
    description: "Ordered list of 1 to 12 tool calls to execute in a single round-trip",
  }),
});

const BatchTool = Tool.make("batch", {
  description:
    "Invoke multiple harness tools (1 to 12 calls) in a single round-trip. Supports sequential chains (with stopOnError) and parallel read-only fan-out (automatically serializing mutating/stateful steps). Every inner call validates against its tool schema and runs through normal workspace security and diagnostic middleware.",
  parameters: BatchParams,
  success: MultimodalResult,
  failure: ToolExecutionError,
}).annotate(Tool.OpenWorld, true);

/** @stability unstable */
export const BatchToolkit = Toolkit.make(BatchTool);

type BatchCall = typeof BatchCallSpec.Type;
type ImageBlock = Extract<MultimodalResultType[number], { readonly type: "image" }>;

interface IndexedCall {
  readonly index: number;
  readonly call: BatchCall;
}

interface StepOutcome {
  readonly index: number;
  readonly label: string;
  readonly tool: string;
  readonly status: "ok" | "error" | "skipped";
  readonly durationMs: number;
  readonly text: string;
  readonly images: ReadonlyArray<ImageBlock>;
}

type PureTool = Tool.Tool<
  string,
  {
    readonly parameters: Schema.Codec<unknown, unknown, never, never>;
    readonly success: Schema.Codec<unknown, unknown, never, never>;
    readonly failure: Schema.Codec<unknown, unknown, never, never>;
    readonly failureMode: Tool.FailureMode;
  },
  never
>;

interface BatchDispatcher {
  readonly availableTools: ReadonlyArray<string>;
  readonly hasTool: (name: string) => boolean;
  readonly isReadOnlyTool: (name: string) => boolean;
  readonly invoke: (
    name: string,
    args: Schema.Json,
    batchId: string,
  ) => Effect.Effect<Option.Option<Tool.HandlerResult<Tool.Any>>, ToolExecutionError>;
}

const formatStepLabel = (item: IndexedCall): string =>
  item.call.id !== undefined && Str.trim(item.call.id).length > 0
    ? `${item.index + 1}:${Str.trim(item.call.id)}`
    : `${item.index + 1}`;

const makeErrorOutcome = (params: {
  readonly item: IndexedCall;
  readonly durationMs: number;
  readonly text: string;
}): StepOutcome => ({
  index: params.item.index,
  label: formatStepLabel(params.item),
  tool: params.item.call.tool,
  status: "error",
  durationMs: params.durationMs,
  text: params.text,
  images: [],
});

const makeSkippedOutcome = (item: IndexedCall): StepOutcome => ({
  index: item.index,
  label: formatStepLabel(item),
  tool: item.call.tool,
  status: "skipped",
  durationMs: 0,
  text: "Skipped after earlier failure (stopOnError=true).",
  images: [],
});

const groupParallelWaves = (
  calls: ReadonlyArray<IndexedCall>,
  isReadOnlyTool: (name: string) => boolean,
): ReadonlyArray<ReadonlyArray<IndexedCall>> => {
  const waves: Array<Array<IndexedCall>> = [];
  for (const item of calls) {
    const previous = waves.at(-1);
    if (
      isReadOnlyTool(item.call.tool) &&
      previous !== undefined &&
      Arr.every(previous, (entry) => isReadOnlyTool(entry.call.tool))
    ) {
      previous.push(item);
    } else {
      waves.push([item]);
    }
  }
  return waves;
};

const extractResultBlocks = (
  value: unknown,
): { readonly text: string; readonly images: ReadonlyArray<ImageBlock> } => {
  if (Predicate.isString(value)) {
    return { text: value, images: [] };
  }
  if (!Arr.isArray(value)) {
    return { text: `${value}`, images: [] };
  }
  const texts: Array<string> = [];
  const images: Array<ImageBlock> = [];
  for (const item of value) {
    if (!Predicate.isObject(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    if (rec["type"] === "text" && Predicate.isString(rec["text"])) {
      texts.push(rec["text"]);
    } else if (
      rec["type"] === "image" &&
      rec["data"] instanceof Uint8Array &&
      Predicate.isString(rec["mimeType"])
    ) {
      images.push({ type: "image", data: rec["data"], mimeType: rec["mimeType"] });
    }
  }
  return { text: Arr.join(texts, "\n"), images };
};

const formatBatchResponse = (params: {
  readonly outcomes: ReadonlyArray<StepOutcome>;
  readonly totalDurationMs: number;
}): MultimodalResultType => {
  const { outcomes, totalDurationMs } = params;
  const okCount = Arr.filter(outcomes, (o) => o.status === "ok").length;
  const failCount = Arr.filter(outcomes, (o) => o.status === "error").length;
  const skipCount = Arr.filter(outcomes, (o) => o.status === "skipped").length;
  const statusTag = failCount === 0 ? "PASS" : okCount > 0 ? "PARTIAL" : "FAIL";
  const summaryParts = [`${okCount}/${outcomes.length} succeeded`];
  if (failCount > 0) {
    summaryParts.push(`${failCount} failed`);
  }
  if (skipCount > 0) {
    summaryParts.push(`${skipCount} skipped`);
  }
  const sections: Array<string> = [
    `Batch ${statusTag}: ${Arr.join(summaryParts, ", ")} (${totalDurationMs}ms)`,
  ];
  const images: Array<ImageBlock> = [];
  for (const item of outcomes) {
    const badge = item.status === "ok" ? "OK" : item.status === "error" ? "FAIL" : "SKIPPED";
    const timing = item.status === "skipped" ? "" : ` (${item.durationMs}ms)`;
    sections.push(`[${item.label}] ${item.tool} — ${badge}${timing}\n${item.text}`);
    images.push(...item.images);
  }
  return [{ type: "text", text: Arr.join(sections, "\n\n") }, ...images];
};

const executeOneCall = Effect.fnUntraced(function* (
  dispatcher: BatchDispatcher,
  item: IndexedCall,
  batchId: string,
): Effect.fn.Return<StepOutcome> {
  const toolName = item.call.tool;
  if (toolName === "batch") {
    return makeErrorOutcome({
      item,
      durationMs: 0,
      text: "Nested 'batch' calls are not allowed.",
    });
  }
  if (!dispatcher.hasTool(toolName)) {
    return makeErrorOutcome({
      item,
      durationMs: 0,
      text: `Unknown or unavailable tool '${toolName}'. Available tools: ${Arr.join(dispatcher.availableTools, ", ")}`,
    });
  }
  const args = (item.call.arguments ?? {}) as Schema.Json;
  const [duration, outcome] = yield* dispatcher
    .invoke(toolName, args, batchId)
    .pipe(Effect.result, Effect.timed);
  const durationMs = Math.round(Duration.toMillis(duration));
  if (Result.isFailure(outcome)) {
    return makeErrorOutcome({ item, durationMs, text: outcome.failure.message });
  }
  if (Option.isNone(outcome.success)) {
    return {
      index: item.index,
      label: formatStepLabel(item),
      tool: toolName,
      status: "ok",
      durationMs,
      text: "(no output)",
      images: [],
    };
  }
  const { text, images } = extractResultBlocks(outcome.success.value.result);
  return {
    index: item.index,
    label: formatStepLabel(item),
    tool: toolName,
    status: "ok",
    durationMs,
    text,
    images,
  };
});

const runWaves = Effect.fnUntraced(function* (params: {
  readonly dispatcher: BatchDispatcher;
  readonly waves: ReadonlyArray<ReadonlyArray<IndexedCall>>;
  readonly stopOnError: boolean;
  readonly batchId: string;
}): Effect.fn.Return<ReadonlyArray<StepOutcome>> {
  const outcomes: Array<StepOutcome> = [];
  let halted = false;
  for (const wave of params.waves) {
    if (halted) {
      for (const item of wave) {
        outcomes.push(makeSkippedOutcome(item));
      }
      continue;
    }
    const waveResults = yield* Effect.forEach(
      wave,
      (item) => executeOneCall(params.dispatcher, item, params.batchId),
      { concurrency: wave.length > 1 ? PARALLEL_READ_CONCURRENCY : 1 },
    );
    outcomes.push(...waveResults);
    if (params.stopOnError && Arr.some(waveResults, (r) => r.status === "error")) {
      halted = true;
    }
  }
  return outcomes;
});

const runBatch = Effect.fn("McpTools.batch")(function* (deps: {
  readonly dispatcher: BatchDispatcher;
  readonly params: typeof BatchParams.Type;
  readonly batchId: string;
}): Effect.fn.Return<MultimodalResultType, ToolExecutionError> {
  const { dispatcher, params, batchId } = deps;
  if (params.calls.length === 0) {
    return yield* ToolExecutionError.make({
      tool: "batch",
      message: "batch requires at least 1 call in 'calls'",
    });
  }
  if (params.calls.length > MAX_BATCH_CALLS) {
    return yield* ToolExecutionError.make({
      tool: "batch",
      message: `batch supports at most ${MAX_BATCH_CALLS} calls (received ${params.calls.length})`,
    });
  }
  const mode = params.mode ?? "sequential";
  const stopOnError = params.stopOnError ?? mode === "sequential";
  const indexed: ReadonlyArray<IndexedCall> = Arr.map(params.calls, (call, index) => ({
    index,
    call,
  }));
  const waves =
    mode === "parallel"
      ? groupParallelWaves(indexed, dispatcher.isReadOnlyTool)
      : Arr.map(indexed, (item) => [item]);
  const [duration, outcomes] = yield* Effect.timed(
    runWaves({ dispatcher, waves, stopOnError, batchId }),
  );
  return formatBatchResponse({
    outcomes,
    totalDurationMs: Math.round(Duration.toMillis(duration)),
  });
});

/**
 * Builds the `batch` tool handler layer dispatching against a specific target `Toolkit`,
 * deriving read-only wave eligibility directly from each tool's `Tool.Readonly` annotation
 * and suppressing redundant inner middleware sanitization/spilling via `InsideBatch`.
 *
 * @stability unstable
 */
export const makeBatchToolkitLayer = <Tools extends Record<string, PureTool>>(
  targetToolkit: Toolkit.Toolkit<Tools>,
) =>
  BatchToolkit.toLayer(
    Effect.gen(function* () {
      const target = yield* targetToolkit;
      const ctx = yield* Effect.context<Tool.HandlerServices<Tools[keyof Tools]>>();
      const mw = yield* ToolMiddleware;
      const readOnlySet = new Set(
        Arr.filterMap(Rec.toEntries(targetToolkit.tools), ([name, tool]) =>
          Context.get(tool.annotations, Tool.Readonly) ? Result.succeed(name) : Result.failVoid,
        ),
      );
      let batchCounter = 0;
      const dispatcher: BatchDispatcher = {
        availableTools: Rec.keys(target.tools),
        hasTool: (name) => name in target.tools,
        isReadOnlyTool: (name) => readOnlySet.has(name),
        invoke: (name, args, batchId) =>
          target.handle(name as keyof Tools, args).pipe(
            Effect.flatMap((stream) => Stream.runLast(stream)),
            Effect.mapError((error) =>
              ToolExecutionError.make({ tool: name, message: formatUnknownError(error) }),
            ),
            Effect.provideContext(ctx),
            Effect.provideService(InsideBatch, true),
            Effect.provideService(CurrentBatchId, Option.some(batchId)),
          ),
      };
      return BatchToolkit.of({
        batch: mw.blocks(
          "batch",
          (params) => {
            batchCounter += 1;
            return runBatch({ dispatcher, params, batchId: `batch_${batchCounter}` });
          },
          { emitEvents: false },
        ),
      });
    }),
  );
