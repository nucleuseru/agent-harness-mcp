import {
  Array as Arr,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Result,
  String as Str,
} from "effect";

import { WorkspaceConfig } from "../../workspace/config";
import { WorkspaceGuard } from "../../workspace/confinement";
import { SubtreeAgents } from "../../workspace/subtree-agents";
import { TaskStore } from "../../workspace/tasks";
import { currentSessionPrefix, TrajectoryLogger } from "../logging";
import { ToolExecutionError } from "../tools/read-definitions";
import { LoopGuard } from "./loop-guard";
import {
  type ApplyPolicy,
  blocksShape,
  byteLength,
  type CleanText,
  makeApplyPolicy,
  makeCleanText,
  type MultimodalResultType,
  type OutputShape,
  textShape,
  TOOL_OUTPUT_POLICIES,
} from "./output-policy";
import { TaskAnchor } from "./task-anchor";

export { TOOL_OUTPUT_POLICIES };

type Handler<P, A, R> = (params: P) => Effect.Effect<A, ToolExecutionError, R>;

interface MiddlewareRuntime {
  readonly rootRealPath: string;
  readonly cleanText: CleanText;
  readonly applyPolicy: ApplyPolicy;
  readonly loopGuard: LoopGuard["Service"];
  readonly taskAnchor: TaskAnchor["Service"];
  readonly subtreeAgents: SubtreeAgents["Service"];
  readonly trajectory: TrajectoryLogger["Service"];
}

/** @stability unstable */
export interface ToolMiddlewareService {
  readonly text: <P, R>(tool: string, handler: Handler<P, string, R>) => Handler<P, string, R>;
  readonly blocks: <P, R>(
    tool: string,
    handler: Handler<P, MultimodalResultType, R>,
  ) => Handler<P, MultimodalResultType, R>;
}

const runPreCheck = (rt: MiddlewareRuntime, tool: string, params: unknown, sessionPrefix: string) =>
  rt.loopGuard.checkBefore({ tool, args: params }).pipe(
    Effect.flatMap((verdict) =>
      verdict.level === "break"
        ? rt.trajectory
            .record({
              tool,
              args: params,
              durationMs: 0,
              rawBytes: 0,
              outputBytes: byteLength(verdict.message),
              isError: true,
              loopLevel: "break",
              sessionPrefix,
            })
            .pipe(Effect.andThen(ToolExecutionError.make({ tool, message: verdict.message })))
        : Effect.void,
    ),
  );

const collectNotices = Effect.fnUntraced(function* (params: {
  readonly rt: MiddlewareRuntime;
  readonly tool: string;
  readonly args: unknown;
  readonly fingerprintText: string;
  readonly failed: boolean;
}) {
  const { rt, tool, args, fingerprintText, failed } = params;
  const verdict = yield* rt.loopGuard.record({
    tool,
    args,
    output: fingerprintText,
    failed,
    rootRealPath: rt.rootRealPath,
  });
  if (verdict.level === "break") {
    return { loopLevel: "break" as const, breakMessage: verdict.message, notice: undefined };
  }
  const notices: Array<string> = [];
  if (verdict.level === "nudge") {
    notices.push(verdict.message);
  }
  const subtree = failed
    ? Option.none<string>()
    : yield* rt.subtreeAgents.collectForCall(tool, args);
  if (Option.isSome(subtree)) {
    notices.push(subtree.value);
  }
  const anchor = yield* rt.taskAnchor.afterCall({
    tool,
    params: args,
    output: fingerprintText,
    failed,
    rootRealPath: rt.rootRealPath,
  });
  const scopeDrift = Option.isSome(anchor) && Str.includes("[Task scope]")(anchor.value);
  if (Option.isSome(anchor)) {
    notices.push(anchor.value);
  }
  return {
    loopLevel: verdict.level,
    breakMessage: undefined,
    scopeDrift,
    notice: notices.length === 0 ? undefined : Arr.join(notices, "\n\n"),
  };
});

const FILE_MUTATION_TOOLS: ReadonlyArray<string> = [
  "write",
  "edit",
  "multi_edit",
  "move_file",
  "delete_file",
];

const isPassingVerifyResult = (tool: string, failed: boolean, output: string): boolean =>
  tool === "verify" && !failed && Str.startsWith("Verification PASS")(output);

const handleFailureOutcome = Effect.fnUntraced(function* (params: {
  readonly rt: MiddlewareRuntime;
  readonly tool: string;
  readonly args: unknown;
  readonly rawMessage: string;
  readonly durationMs: number;
  readonly sessionPrefix: string;
}) {
  const { rt, tool, args, rawMessage, durationMs, sessionPrefix } = params;
  const clean = rt.cleanText(rawMessage);
  const message = yield* rt.applyPolicy(tool, clean);
  const post = yield* collectNotices({ rt, tool, args, fingerprintText: clean, failed: true });
  const finalMsg =
    post.breakMessage ?? (post.notice === undefined ? message : `${message}\n\n${post.notice}`);
  yield* rt.trajectory.record({
    tool,
    args,
    durationMs,
    rawBytes: byteLength(clean),
    outputBytes: byteLength(finalMsg),
    isError: true,
    loopLevel: post.loopLevel,
    sessionPrefix,
    mutated: false,
    scopeDrift: post.scopeDrift,
    passedVerify: false,
  });
  return yield* ToolExecutionError.make({ tool, message: finalMsg });
});

const makeWrap =
  (rt: MiddlewareRuntime) =>
  <A>(tool: string, shape: OutputShape<A>) =>
  <P, R>(handler: Handler<P, A, R>): Handler<P, A, R> =>
    Effect.fn(`ToolMiddleware.${tool}`)(function* (params: P) {
      const sessionPrefix = yield* currentSessionPrefix;
      yield* runPreCheck(rt, tool, params, sessionPrefix);
      const [duration, outcome] = yield* handler(params).pipe(Effect.result, Effect.timed);
      const durationMs = Math.round(Duration.toMillis(duration));
      if (Result.isFailure(outcome)) {
        return yield* handleFailureOutcome({
          rt,
          tool,
          args: params,
          rawMessage: outcome.failure.message,
          durationMs,
          sessionPrefix,
        });
      }
      const { output, fingerprintText, outputBytes } = yield* shape.sanitize(outcome.success);
      const post = yield* collectNotices({
        rt,
        tool,
        args: params,
        fingerprintText,
        failed: false,
      });
      const finalBytes =
        post.breakMessage === undefined
          ? outputBytes + (post.notice === undefined ? 0 : byteLength(post.notice))
          : byteLength(post.breakMessage);
      yield* rt.trajectory.record({
        tool,
        args: params,
        durationMs,
        rawBytes: byteLength(fingerprintText),
        outputBytes: finalBytes,
        isError: post.breakMessage !== undefined,
        loopLevel: post.loopLevel,
        sessionPrefix,
        mutated: post.breakMessage === undefined && Arr.contains(FILE_MUTATION_TOOLS, tool),
        scopeDrift: post.scopeDrift,
        passedVerify: isPassingVerifyResult(tool, post.breakMessage !== undefined, fingerprintText),
      });
      if (post.breakMessage !== undefined) {
        return yield* ToolExecutionError.make({ tool, message: post.breakMessage });
      }
      return post.notice === undefined ? output : shape.annotate(output, post.notice);
    });

const makeService = Effect.gen(function* () {
  const guard = yield* WorkspaceGuard;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const loopGuard = yield* LoopGuard;
  const taskAnchor = yield* TaskAnchor;
  const subtreeAgents = yield* SubtreeAgents;
  const trajectory = yield* TrajectoryLogger;
  const maybeConfig = yield* Effect.serviceOption(WorkspaceConfig);
  const envAllowlist = Option.isSome(maybeConfig) ? maybeConfig.value.bashEnvAllowlist : [];

  const cleanText = makeCleanText(envAllowlist);
  const applyPolicy = makeApplyPolicy({ fs, pathService, rootRealPath: guard.rootRealPath });
  const wrap = makeWrap({
    rootRealPath: guard.rootRealPath,
    cleanText,
    applyPolicy,
    loopGuard,
    taskAnchor,
    subtreeAgents,
    trajectory,
  });

  return ToolMiddleware.of({
    text: (tool, handler) => wrap(tool, textShape({ tool, cleanText, applyPolicy }))(handler),
    blocks: (tool, handler) => wrap(tool, blocksShape({ tool, cleanText, applyPolicy }))(handler),
  });
});

/** @stability unstable */
export class ToolMiddleware extends Context.Service<ToolMiddleware, ToolMiddlewareService>()(
  "web-agent-harness/mcp/middleware/tool-middleware/ToolMiddleware",
) {
  /** @stability unstable */
  static readonly layer = Layer.effect(ToolMiddleware, makeService).pipe(
    Layer.provide(LoopGuard.layer),
    Layer.provide(TaskAnchor.layer),
    Layer.provide(TaskStore.layer),
    Layer.provide(SubtreeAgents.layer),
    Layer.provide(TrajectoryLogger.layer),
  );
}
