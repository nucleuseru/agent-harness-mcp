import { Array as Arr, Context, Effect, FileSystem, Layer, Path, Result } from "effect";

import { stripAnsi } from "../../shared/ansi";
import { WorkspaceGuard } from "../../workspace/confinement";
import { hostSecretValues, redactSecrets } from "../../workspace/env-scrub";
import { capWithSpill, type OutputPolicy } from "../../workspace/output-spill";
import { coalesceMultimodalBlocks } from "../tools/agent-tool-adapter";
import { type MultimodalResultType, ToolExecutionError } from "../tools/read-definitions";
import { LoopGuard } from "./loop-guard";

const KIB = 1024;

/** Per-tool inline output caps; tools not listed are only sanitized. */
/** @stability unstable */
export const TOOL_OUTPUT_POLICIES: Readonly<Record<string, OutputPolicy>> = {
  read_many: { maxBytes: 40 * KIB, strategy: "head" },
  bash: { maxBytes: 16 * KIB, strategy: "head_tail" },
  process_read: { maxBytes: 16 * KIB, strategy: "head_tail" },
  verify: { maxBytes: 36 * KIB, strategy: "head_tail" },
  grep: { maxBytes: 16 * KIB, strategy: "head" },
  find: { maxBytes: 16 * KIB, strategy: "head" },
};

type Handler<P, A, R> = (params: P) => Effect.Effect<A, ToolExecutionError, R>;
type CleanText = (text: string) => string;
type ApplyPolicy = (tool: string, clean: string) => Effect.Effect<string>;
type CheckBefore = (tool: string, params: unknown) => Effect.Effect<void, ToolExecutionError>;
type VerdictFor = (
  tool: string,
  params: unknown,
  output: string,
  failed: boolean,
) => Effect.Effect<string | undefined, ToolExecutionError>;

interface SanitizedOutput<A> {
  readonly output: A;
  readonly fingerprintText: string;
}

interface OutputShape<A> {
  readonly sanitize: (output: A) => Effect.Effect<SanitizedOutput<A>>;
  readonly annotate: (output: A, notice: string) => A;
}

/** @stability unstable */
export interface ToolMiddlewareService {
  readonly text: <P, R>(tool: string, handler: Handler<P, string, R>) => Handler<P, string, R>;
  readonly blocks: <P, R>(
    tool: string,
    handler: Handler<P, MultimodalResultType, R>,
  ) => Handler<P, MultimodalResultType, R>;
}

const blocksToText = (blocks: MultimodalResultType): string =>
  Arr.join(
    Arr.filterMap(blocks, (block) =>
      block.type === "text" ? Result.succeed(block.text) : Result.failVoid,
    ),
    "\n",
  );

const annotateBlocks = (blocks: MultimodalResultType, notice: string): MultimodalResultType => {
  const coalesced = coalesceMultimodalBlocks(blocks);
  const [first, ...rest] = coalesced;
  return first !== undefined && first.type === "text"
    ? Arr.prepend(rest, { type: "text", text: `${first.text}\n\n${notice}` })
    : Arr.prepend(coalesced, { type: "text", text: notice });
};

const makeCleanText =
  (secrets: ReadonlyArray<string>): CleanText =>
  (text) =>
    redactSecrets({ text: stripAnsi(text), secretValues: secrets });

const makeApplyPolicy = (deps: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
}): ApplyPolicy => {
  const { fs, pathService, rootRealPath } = deps;
  return (tool, clean) => {
    const policy = TOOL_OUTPUT_POLICIES[tool];
    return policy === undefined
      ? Effect.succeed(clean)
      : capWithSpill({ fs, pathService, rootRealPath, tool, text: clean, policy });
  };
};

const makeCheckBefore =
  (loopGuard: LoopGuard["Service"]): CheckBefore =>
  (tool, params) =>
    loopGuard
      .checkBefore({ tool, args: params })
      .pipe(
        Effect.flatMap((verdict) =>
          verdict.level === "break"
            ? ToolExecutionError.make({ tool, message: verdict.message })
            : Effect.void,
        ),
      );

const makeVerdictFor =
  (loopGuard: LoopGuard["Service"], rootRealPath: string): VerdictFor =>
  (tool, params, output, failed) =>
    loopGuard
      .record({ tool, args: params, output, failed, rootRealPath })
      .pipe(
        Effect.flatMap((verdict) =>
          verdict.level === "break"
            ? ToolExecutionError.make({ tool, message: verdict.message })
            : Effect.succeed(verdict.level === "nudge" ? verdict.message : undefined),
        ),
      );

const makeWrap =
  (
    cleanText: CleanText,
    applyPolicy: ApplyPolicy,
    checkBefore: CheckBefore,
    verdictFor: VerdictFor,
  ) =>
  <A>(tool: string, shape: OutputShape<A>) =>
  <P, R>(handler: Handler<P, A, R>): Handler<P, A, R> =>
    Effect.fn(`ToolMiddleware.${tool}`)(function* (params: P) {
      yield* checkBefore(tool, params);
      const outcome = yield* Effect.result(handler(params));
      if (Result.isFailure(outcome)) {
        const clean = cleanText(outcome.failure.message);
        const message = yield* applyPolicy(tool, clean);
        const notice = yield* verdictFor(tool, params, clean, true);
        return yield* ToolExecutionError.make({
          tool,
          message: notice === undefined ? message : `${message}\n\n${notice}`,
        });
      }
      const { output, fingerprintText } = yield* shape.sanitize(outcome.success);
      const notice = yield* verdictFor(tool, params, fingerprintText, false);
      return notice === undefined ? output : shape.annotate(output, notice);
    });

const textShape = (
  tool: string,
  cleanText: CleanText,
  applyPolicy: ApplyPolicy,
): OutputShape<string> => ({
  sanitize: (raw) => {
    const clean = cleanText(raw);
    return applyPolicy(tool, clean).pipe(
      Effect.map((output) => ({ output, fingerprintText: clean })),
    );
  },
  annotate: (output, notice) => `${output}\n\n${notice}`,
});

const blocksShape = (
  tool: string,
  cleanText: CleanText,
  applyPolicy: ApplyPolicy,
): OutputShape<MultimodalResultType> => ({
  sanitize: (raw) => {
    const clean = cleanText(blocksToText(raw));
    return applyPolicy(tool, clean).pipe(
      Effect.map((text) => ({
        output: Arr.appendAll(
          text.length > 0 ? [{ type: "text" as const, text }] : [],
          Arr.filter(raw, (block) => block.type !== "text"),
        ),
        fingerprintText: clean,
      })),
    );
  },
  annotate: annotateBlocks,
});

const makeService = Effect.gen(function* () {
  const guard = yield* WorkspaceGuard;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const loopGuard = yield* LoopGuard;
  const cleanText = makeCleanText(hostSecretValues());
  const applyPolicy = makeApplyPolicy({ fs, pathService, rootRealPath: guard.rootRealPath });
  const wrap = makeWrap(
    cleanText,
    applyPolicy,
    makeCheckBefore(loopGuard),
    makeVerdictFor(loopGuard, guard.rootRealPath),
  );

  return ToolMiddleware.of({
    text: (tool, handler) => wrap(tool, textShape(tool, cleanText, applyPolicy))(handler),
    blocks: (tool, handler) => wrap(tool, blocksShape(tool, cleanText, applyPolicy))(handler),
  });
});

/** @stability unstable */
export class ToolMiddleware extends Context.Service<ToolMiddleware, ToolMiddlewareService>()(
  "web-agent-harness/mcp/middleware/tool-middleware/ToolMiddleware",
) {
  /** @stability unstable */
  static readonly layer = Layer.effect(ToolMiddleware, makeService).pipe(
    Layer.provide(LoopGuard.layer),
  );
}
