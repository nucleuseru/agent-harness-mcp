import { Clock, Context, Duration, Effect, FileSystem, Layer, Option, Path, Result } from "effect";

import { WorkspaceGuard } from "../../workspace/confinement";
import {
  currentSessionPrefix,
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
  InsideBatch,
  makeApplyPolicy,
  makeCleanText,
  type MultimodalResultType,
  type OutputShape,
  textShape,
  TOOL_OUTPUT_POLICIES,
} from "./output-policy";

export { InsideBatch, TOOL_OUTPUT_POLICIES };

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
      const shouldEmit = options?.emitEvents !== false;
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
        });
      }

      const [duration, outcome] = yield* handler(params).pipe(Effect.result, Effect.timed);
      const durationMs = Math.round(Duration.toMillis(duration));
      const endedAtMs = yield* Clock.currentTimeMillis;
      if (Result.isFailure(outcome)) {
        const cleanMessage = insideBatch
          ? outcome.failure.message
          : deps.cleanText(outcome.failure.message);
        if (shouldEmit) {
          yield* emitEvent(deps.eventBus, {
            kind: "tool_end",
            id: callId,
            tool,
            argSummary,
            sessionPrefix,
            durationMs,
            endedAtMs,
            outputBytes: byteLength(cleanMessage),
            isError: true,
            mutated: false,
            preview: summarizeToolOutput({ output: cleanMessage, isError: true }),
          });
        }
        return yield* ToolExecutionError.make({ tool, message: cleanMessage });
      }

      const { output, plainText, outputBytes } = yield* shape.sanitize(
        outcome.success,
        insideBatch,
      );
      if (shouldEmit) {
        yield* emitEvent(deps.eventBus, {
          kind: "tool_end",
          id: callId,
          tool,
          argSummary,
          sessionPrefix,
          durationMs,
          endedAtMs,
          outputBytes,
          isError: false,
          mutated: options?.mutated === true,
          preview: summarizeToolOutput({ output: plainText, isError: false }),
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
