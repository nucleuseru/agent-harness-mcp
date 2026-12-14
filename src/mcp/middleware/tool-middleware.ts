import { Clock, Context, Duration, Effect, FileSystem, Layer, Option, Path, Result } from "effect";

import { WorkspaceGuard } from "../../workspace/confinement";
import {
  computeToolDiffStat,
  currentSessionPrefix,
  formatFullToolArgs,
  formatFullToolOutput,
  type HarnessEvent,
  HarnessEventBus,
  type HarnessEventBusService,
  summarizeToolArgs,
  summarizeToolOutput,
} from "../logging";
import { ToolExecutionError } from "../tools/shared";
import {
  blocksShape,
  byteLength,
  type CleanText,
  CurrentBatchId,
  InsideBatch,
  makeApplyPolicy,
  makeCleanText,
  type MultimodalResultType,
  type OutputShape,
  textShape,
  TOOL_OUTPUT_POLICIES,
  ToolProgressReporter,
} from "./output-policy";

export { CurrentBatchId, InsideBatch, TOOL_OUTPUT_POLICIES, ToolProgressReporter };

type Handler<P, A, R> = (params: P) => Effect.Effect<A, ToolExecutionError, R>;

interface WrapOptions {
  readonly mutated?: boolean | undefined;
  readonly emitEvents?: boolean | undefined;
}

interface ToolMiddlewareService {
  readonly text: <P, R>(
    tool: string,
    handler: Handler<P, string, R>,
    options?: WrapOptions,
  ) => Handler<P, string, R>;
  readonly blocks: <P, R>(
    tool: string,
    handler: Handler<P, MultimodalResultType, R>,
    options?: WrapOptions,
  ) => Handler<P, MultimodalResultType, R>;
}

const emitEvent = (
  eventBus: Option.Option<HarnessEventBusService>,
  event: HarnessEvent,
): Effect.Effect<void> => (Option.isSome(eventBus) ? eventBus.value.publish(event) : Effect.void);

const makeProgressReporter = (
  eventBus: Option.Option<HarnessEventBusService>,
  cleanText: CleanText,
  callId: string,
  shouldEmit: boolean,
): Option.Option<(line: string) => Effect.Effect<void>> =>
  shouldEmit && Option.isSome(eventBus)
    ? Option.some((line) =>
        eventBus.value
          .publish({ kind: "tool_progress", id: callId, line: cleanText(line) })
          .pipe(Effect.asVoid),
      )
    : Option.none();

const emitToolEnd = (params: {
  readonly eventBus: Option.Option<HarnessEventBusService>;
  readonly id: string;
  readonly tool: string;
  readonly argSummary: string;
  readonly sessionPrefix: string;
  readonly durationMs: number;
  readonly endedAtMs: number;
  readonly outputBytes: number;
  readonly isError: boolean;
  readonly mutated: boolean;
  readonly text: string;
  readonly batchId: string | undefined;
  readonly fullArgs: string | undefined;
  readonly diffStat?: ReturnType<typeof computeToolDiffStat>;
}): Effect.Effect<void> =>
  emitEvent(params.eventBus, {
    kind: "tool_end",
    id: params.id,
    tool: params.tool,
    argSummary: params.argSummary,
    sessionPrefix: params.sessionPrefix,
    durationMs: params.durationMs,
    endedAtMs: params.endedAtMs,
    outputBytes: params.outputBytes,
    isError: params.isError,
    mutated: params.mutated,
    preview: summarizeToolOutput({
      output: params.text,
      isError: params.isError,
      tool: params.tool,
    }),
    batchId: params.batchId,
    fullArgs: params.fullArgs,
    fullOutput: formatFullToolOutput(params.text),
    diffStat: params.diffStat,
  });

const makeWrap =
  (deps: {
    readonly cleanText: CleanText;
    readonly eventBus: Option.Option<HarnessEventBusService>;
    readonly nextCallId: () => string;
  }) =>
  <A>(tool: string, shape: OutputShape<A>, options?: WrapOptions) =>
  <P, R>(handler: Handler<P, A, R>): Handler<P, A, R> =>
    Effect.fn(`ToolMiddleware.${tool}`)(function* (params: P) {
      const insideBatch = yield* InsideBatch;
      const batchIdOpt = yield* CurrentBatchId;
      const batchId = Option.getOrUndefined(batchIdOpt);
      const shouldEmit = options?.emitEvents !== false && Option.isSome(deps.eventBus);
      const sessionPrefix = yield* currentSessionPrefix;
      const callId = deps.nextCallId();
      const argSummary = summarizeToolArgs(params);
      const startedAtMs = yield* Clock.currentTimeMillis;
      if (shouldEmit) {
        yield* emitEvent(deps.eventBus, {
          kind: "tool_start",
          id: callId,
          tool,
          argSummary,
          sessionPrefix,
          startedAtMs,
          batchId,
        });
      }

      const reporter = makeProgressReporter(deps.eventBus, deps.cleanText, callId, shouldEmit);
      const [duration, outcome] = yield* handler(params).pipe(
        Effect.provideService(ToolProgressReporter, reporter),
        Effect.result,
        Effect.timed,
      );
      const durationMs = Math.round(Duration.toMillis(duration));
      const endedAtMs = yield* Clock.currentTimeMillis;
      const baseEnd = {
        eventBus: deps.eventBus,
        id: callId,
        tool,
        argSummary,
        sessionPrefix,
        durationMs,
        endedAtMs,
        batchId,
        fullArgs: shouldEmit ? deps.cleanText(formatFullToolArgs(params)) : undefined,
      };
      if (Result.isFailure(outcome)) {
        const cleanMessage = insideBatch
          ? outcome.failure.message
          : deps.cleanText(outcome.failure.message);
        if (shouldEmit) {
          yield* emitToolEnd({
            ...baseEnd,
            outputBytes: byteLength(cleanMessage),
            isError: true,
            mutated: false,
            text: insideBatch ? deps.cleanText(cleanMessage) : cleanMessage,
          });
        }
        return yield* ToolExecutionError.make({ tool, message: cleanMessage });
      }

      const { output, plainText, outputBytes } = yield* shape.sanitize(
        outcome.success,
        insideBatch,
      );
      if (shouldEmit) {
        yield* emitToolEnd({
          ...baseEnd,
          outputBytes,
          isError: false,
          mutated: options?.mutated === true,
          text: insideBatch ? deps.cleanText(plainText) : plainText,
          diffStat: computeToolDiffStat({ tool, args: params }),
        });
      }
      return output;
    });

const makeService = Effect.gen(function* () {
  const guard = yield* WorkspaceGuard;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const eventBus = yield* Effect.serviceOption(HarnessEventBus);
  let callCounter = 0;

  const cleanText = makeCleanText();
  const applyPolicy = makeApplyPolicy({ fs, pathService, rootRealPath: guard.rootRealPath });
  const wrap = makeWrap({
    cleanText,
    eventBus,
    nextCallId: () => {
      callCounter += 1;
      return `call_${callCounter}`;
    },
  });

  return ToolMiddleware.of({
    text: (tool, handler, options) =>
      wrap(tool, textShape({ tool, cleanText, applyPolicy }), options)(handler),
    blocks: (tool, handler, options) =>
      wrap(tool, blocksShape({ tool, cleanText, applyPolicy }), options)(handler),
  });
});

/** @stability unstable */
export class ToolMiddleware extends Context.Service<ToolMiddleware, ToolMiddlewareService>()(
  "agent-harness-mcp/mcp/middleware/tool-middleware/ToolMiddleware",
) {
  /** @stability unstable */
  static readonly layer = Layer.effect(ToolMiddleware, makeService);
}
