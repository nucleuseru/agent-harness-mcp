import { Array as Arr, Effect, type FileSystem, type Path, Result } from "effect";

import { stripAnsi } from "../../shared/ansi";
import { hostSecretValues, redactSecrets } from "../../workspace/env-scrub";
import { capWithSpill, type OutputPolicy } from "../../workspace/output-spill";
import { coalesceMultimodalBlocks } from "../tools/agent-tool-adapter";
import type { MultimodalResultType } from "../tools/read-definitions";

export type { MultimodalResultType };

const KIB = 1024;
const utf8Encoder = new TextEncoder();

/** Per-tool inline output caps; tools not listed are only sanitized. */
/** @stability unstable */
export const TOOL_OUTPUT_POLICIES: Readonly<Record<string, OutputPolicy>> = {
  read_many: { maxBytes: 40 * KIB, strategy: "head" },
  bash: { maxBytes: 16 * KIB, strategy: "head_tail" },
  process_read: { maxBytes: 16 * KIB, strategy: "head_tail" },
  verify: { maxBytes: 36 * KIB, strategy: "head_tail" },
  grep: { maxBytes: 16 * KIB, strategy: "head" },
  find: { maxBytes: 16 * KIB, strategy: "head" },
  git_inspect: { maxBytes: 16 * KIB, strategy: "head" },
  workspace_checkpoint: { maxBytes: 16 * KIB, strategy: "head" },
  code_intel: { maxBytes: 16 * KIB, strategy: "head" },
  browser_open: { maxBytes: 16 * KIB, strategy: "head" },
  browser_act: { maxBytes: 16 * KIB, strategy: "head" },
  browser_snapshot: { maxBytes: 16 * KIB, strategy: "head" },
};

export type CleanText = (text: string) => string;
export type ApplyPolicy = (tool: string, clean: string) => Effect.Effect<string>;

export interface SanitizedOutput<A> {
  readonly output: A;
  readonly fingerprintText: string;
  readonly outputBytes: number;
}

export interface OutputShape<A> {
  readonly sanitize: (output: A) => Effect.Effect<SanitizedOutput<A>>;
  readonly annotate: (output: A, notice: string) => A;
}

export const byteLength = (text: string): number => utf8Encoder.encode(text).byteLength;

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

export const makeCleanText = (envAllowlist?: ReadonlyArray<string>): CleanText => {
  const secrets = hostSecretValues(envAllowlist);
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
    const policy = TOOL_OUTPUT_POLICIES[tool];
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
  sanitize: (raw) => {
    const clean = params.cleanText(raw);
    return params.applyPolicy(params.tool, clean).pipe(
      Effect.map((output) => ({
        output,
        fingerprintText: clean,
        outputBytes: byteLength(output),
      })),
    );
  },
  annotate: (output, notice) => `${output}\n\n${notice}`,
});

export const blocksShape = (params: {
  readonly tool: string;
  readonly cleanText: CleanText;
  readonly applyPolicy: ApplyPolicy;
}): OutputShape<MultimodalResultType> => ({
  sanitize: (raw) => {
    const clean = params.cleanText(blocksToText(raw));
    return params.applyPolicy(params.tool, clean).pipe(
      Effect.map((text) => ({
        output: Arr.appendAll(
          text.length > 0 ? [{ type: "text" as const, text }] : [],
          Arr.filter(raw, (block) => block.type !== "text"),
        ),
        fingerprintText: clean,
        outputBytes: byteLength(text),
      })),
    );
  },
  annotate: annotateBlocks,
});
