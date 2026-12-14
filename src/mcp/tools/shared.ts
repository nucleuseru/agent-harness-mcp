import { Array as Arr, Schema } from "effect";
import type { McpSchema } from "effect/ai";

export class ToolExecutionError extends Schema.TaggedError<ToolExecutionError>()(
  "ToolExecutionError",
  {
    tool: Schema.String,
    message: Schema.String,
  },
) {}

export const mapToolError =
  (tool: string) =>
  (error: { readonly message: string }): ToolExecutionError =>
    ToolExecutionError.make({ tool, message: error.message });

const TextBlockSchema = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
});

const ImageBlockSchema = Schema.Struct({
  type: Schema.Literal("image"),
  data: Schema.Uint8ArrayFromBase64,
  mimeType: Schema.String,
});

export const MultimodalResult = Schema.Array(Schema.Union([TextBlockSchema, ImageBlockSchema]));
export type MultimodalResultType = typeof MultimodalResult.Type;

const coalesceMultimodalBlocks = (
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
