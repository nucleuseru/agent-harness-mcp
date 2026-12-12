import { Array as Arr, Effect, Option, Predicate, Record as Rec, Schema } from "effect";
import type { McpSchema } from "effect/ai";
import { SecureRandom } from "effect/crypto";

import { formatUnknownError } from "../../shared/errors";
import type { WorkspaceGuard } from "../../workspace/confinement";
import { type MultimodalResultType, ToolExecutionError } from "./read-definitions";

export interface RawToolContentBlock {
  readonly type: string;
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
}

export interface ExecutableAgentTool<P> {
  execute(
    toolCallId: string,
    params: P,
    signal?: AbortSignal,
  ): Promise<{
    readonly content: ReadonlyArray<RawToolContentBlock>;
  }>;
}

export interface ExecuteAgentToolInput<P extends Record<string, unknown>> {
  readonly toolName: string;
  readonly agentTool: ExecutableAgentTool<P>;
  readonly guard: WorkspaceGuard["Service"];
  readonly params: P;
  readonly pathToCheck?: string | undefined;
  readonly allowMissingLeaf?: boolean | undefined;
  readonly intent?: "read" | "write" | undefined;
}

const stripUndefined = <P extends Record<string, unknown>>(params: P): P => {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Rec.toEntries(params)) {
    if (value !== undefined) {
      cleaned[key] = value;
    }
  }
  return cleaned as P;
};

const convertRawBlock = (
  block: RawToolContentBlock,
): Effect.Effect<Option.Option<MultimodalResultType[number]>, ToolExecutionError> => {
  if (block.type === "text" && Predicate.isString(block.text)) {
    return Effect.succeedSome({ type: "text" as const, text: block.text });
  }
  if (
    block.type === "image" &&
    Predicate.isString(block.data) &&
    Predicate.isString(block.mimeType)
  ) {
    const mimeType = block.mimeType;
    return Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(block.data).pipe(
      Effect.mapBoth({
        onSuccess: (data) => Option.some({ type: "image" as const, data, mimeType }),
        onFailure: (error) =>
          ToolExecutionError.make({
            tool: "read",
            message: `Failed to decode base64 image data: ${formatUnknownError(error)}`,
          }),
      }),
    );
  }
  return Effect.succeedNone;
};

export const toMultimodalBlocks = (
  content: ReadonlyArray<RawToolContentBlock>,
): Effect.Effect<MultimodalResultType, ToolExecutionError> =>
  Effect.forEach(content, convertRawBlock, { concurrency: 1 }).pipe(Effect.map(Arr.getSomes));

export const formatTextResultContent = (content: ReadonlyArray<RawToolContentBlock>): string => {
  const parts: Array<string> = [];
  for (const block of content) {
    if (block.type === "text" && Predicate.isString(block.text)) {
      parts.push(block.text);
    } else if (block.type === "image") {
      parts.push(`[image: ${block.mimeType ?? "unknown"}]`);
    }
  }
  return Arr.join(parts, "\n");
};

export const coalesceMultimodalBlocks = (
  blocks: ReadonlyArray<MultimodalResultType[number]>,
): MultimodalResultType => {
  const textParts: Array<string> = [];
  const imageBlocks: Array<MultimodalResultType[number]> = [];
  for (const block of blocks) {
    if (block.type === "text") {
      textParts.push(block.text);
    } else {
      imageBlocks.push(block);
    }
  }
  return textParts.length > 0
    ? [{ type: "text", text: Arr.join(textParts, "\n\n") }, ...imageBlocks]
    : imageBlocks;
};

/** @stability unstable */
export const toMcpContentBlocks = (
  blocks: MultimodalResultType,
): McpSchema.CallToolResult["content"] =>
  Arr.map(coalesceMultimodalBlocks(blocks), (block) =>
    block.type === "text"
      ? { type: "text" as const, text: block.text }
      : {
          type: "image" as const,
          data: block.data,
          mimeType: block.mimeType,
        },
  );

export const executeRawAgentTool = <P extends Record<string, unknown>>(
  input: ExecuteAgentToolInput<P>,
): Effect.Effect<ReadonlyArray<RawToolContentBlock>, ToolExecutionError> =>
  Effect.gen(function* () {
    const { toolName, agentTool, guard, params, pathToCheck, allowMissingLeaf, intent } = input;
    if (pathToCheck !== undefined) {
      yield* guard
        .resolveContainedPath(pathToCheck, {
          allowMissingLeaf: allowMissingLeaf ?? false,
          intent: intent ?? "read",
        })
        .pipe(
          Effect.mapError((error) =>
            ToolExecutionError.make({ tool: toolName, message: error.message }),
          ),
        );
    }

    const signal = yield* Effect.abortSignal;
    const cleanedParams = stripUndefined(params);
    const result = yield* Effect.tryPromise({
      try: () => agentTool.execute(SecureRandom.uuidV4Unsafe(), cleanedParams, signal),
      catch: (error) =>
        ToolExecutionError.make({ tool: toolName, message: formatUnknownError(error) }),
    });

    return result.content;
  }).pipe(Effect.scoped);

export const executeAgentTool = <P extends Record<string, unknown>>(
  input: ExecuteAgentToolInput<P>,
): Effect.Effect<string, ToolExecutionError> =>
  executeRawAgentTool(input).pipe(Effect.map(formatTextResultContent));
