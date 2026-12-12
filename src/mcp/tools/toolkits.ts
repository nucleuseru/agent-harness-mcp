import { Layer } from "effect";
import { Toolkit } from "effect/ai";

import { toMcpContentBlocks } from "./agent-tool-adapter";
import { ProcessToolkit, ProcessToolkitLayer } from "./process-handlers";
import { ReadOnlyToolkit, ReadOnlyToolkitLayer, ToolExecutionError } from "./read-handlers";
import { WriteToolkit, WriteToolkitLayer } from "./write-handlers";

export { ReadOnlyToolkit, ReadOnlyToolkitLayer, toMcpContentBlocks, ToolExecutionError };

/** @stability unstable */
export const CodingToolkit = Toolkit.merge(ReadOnlyToolkit, WriteToolkit, ProcessToolkit);

/** @stability unstable */
export const CodingToolkitLayer = Layer.mergeAll(
  ReadOnlyToolkitLayer,
  WriteToolkitLayer,
  ProcessToolkitLayer,
);
