import { Array as Arr, Context, Effect, type FileSystem, Option, type Path, Result } from "effect";

import { stripAnsi } from "../../shared/ansi";
import { hostSecretValues, redactSecrets } from "../../workspace/env-scrub";
import { capWithSpill, type OutputPolicy } from "../../workspace/output-spill";
import type { MultimodalResultType } from "../tools/shared";

export type { MultimodalResultType };

const KIB = 1024;
const utf8Encoder = new TextEncoder();

/**
 * When `true`, `ToolMiddleware` skips redundant ANSI/secret redaction and disk spilling
 * because the enclosing `batch` call sanitizes and spills the combined output once.
 */
export const InsideBatch = Context.Reference<boolean>(
  "agent-harness-mcp/mcp/middleware/output-policy/InsideBatch",
  { defaultValue: () => false },
);

/** Optional identifier of the enclosing `batch` invocation, used for TUI grouping. */
export const CurrentBatchId = Context.Reference<Option.Option<string>>(
  "agent-harness-mcp/mcp/middleware/output-policy/CurrentBatchId",
  { defaultValue: () => Option.none() },
);

/** Optional live progress callback provided by `ToolMiddleware` for streaming tool output lines. */
export const ToolProgressReporter = Context.Reference<
  Option.Option<(line: string) => Effect.Effect<void>>
>("agent-harness-mcp/mcp/middleware/output-policy/ToolProgressReporter", {
  defaultValue: () => Option.none(),
});

/** Per-tool inline output caps; tools not listed are only sanitized. */
/** @stability unstable */
export const TOOL_OUTPUT_POLICIES = {
  batch: { maxBytes: 40 * KIB, strategy: "head" },
  bash: { maxBytes: 16 * KIB, strategy: "head_tail" },
} as const satisfies Readonly<Record<string, OutputPolicy>>;

export type CleanText = (text: string) => string;
type ApplyPolicy = (tool: string, clean: string) => Effect.Effect<string>;

interface SanitizedOutput<A> {
  readonly output: A;
  readonly plainText: string;
  readonly outputBytes: number;
}

export interface OutputShape<A> {
  readonly sanitize: (output: A, insideBatch: boolean) => Effect.Effect<SanitizedOutput<A>>;
}

export const byteLength = (text: string): number => utf8Encoder.encode(text).byteLength;

const blocksToText = (blocks: MultimodalResultType): string =>
  Arr.join(
    Arr.filterMap(blocks, (block) =>
      block.type === "text" ? Result.succeed(block.text) : Result.failVoid,
    ),
    "\n",
  );

export const makeCleanText = (): CleanText => {
  const secrets = hostSecretValues();
  return (text) => redactSecrets({ text: stripAnsi(text), secretValues: secrets });
};

/** @stability unstable */
export const makeApplyPolicy = (deps: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
}): ApplyPolicy => {
  const { fs, pathService, rootRealPath } = deps;
  return (tool, clean) => {
    const policy = (TOOL_OUTPUT_POLICIES as Readonly<Record<string, OutputPolicy>>)[tool];
    return policy === undefined
      ? Effect.succeed(clean)
      : capWithSpill({ fs, pathService, rootRealPath, tool, text: clean, policy });
  };
};

export const textShape = (params: {
  readonly tool: string;
  readonly cleanText: CleanText;
  readonly applyPolicy: ApplyPolicy;
}): OutputShape<string> => ({
  sanitize: (raw, insideBatch) => {
    if (insideBatch) {
      return Effect.succeed({ output: raw, plainText: raw, outputBytes: byteLength(raw) });
    }
    const clean = params.cleanText(raw);
    return params.applyPolicy(params.tool, clean).pipe(
      Effect.map((output) => ({
        output,
        plainText: clean,
        outputBytes: byteLength(output),
      })),
    );
  },
});

export const blocksShape = (params: {
  readonly tool: string;
  readonly cleanText: CleanText;
  readonly applyPolicy: ApplyPolicy;
}): OutputShape<MultimodalResultType> => ({
  sanitize: (raw, insideBatch) => {
    const rawText = blocksToText(raw);
    if (insideBatch) {
      return Effect.succeed({
        output: raw,
        plainText: rawText,
        outputBytes: byteLength(rawText),
      });
    }
    const clean = params.cleanText(rawText);
    return params.applyPolicy(params.tool, clean).pipe(
      Effect.map((text) => ({
        output: Arr.appendAll(
          text.length > 0 ? [{ type: "text" as const, text }] : [],
          Arr.filter(raw, (block) => block.type !== "text"),
        ),
        plainText: clean,
        outputBytes: byteLength(text),
      })),
    );
  },
});
