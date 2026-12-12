import { Layer } from "effect";
import { Toolkit } from "effect/ai";

import { ProcessManager } from "../../process/manager";
import { FileFingerprints } from "../../workspace/file-fingerprints";
import { ToolMiddleware } from "../middleware/tool-middleware";
import { toMcpContentBlocks } from "./agent-tool-adapter";
import { ProcessToolkit, ProcessToolkitLayer } from "./process-handlers";
import { ReadOnlyToolkit, ReadOnlyToolkitLayer, ToolExecutionError } from "./read-handlers";
import { WriteToolkit, WriteToolkitLayer } from "./write-handlers";

export { ReadOnlyToolkit, toMcpContentBlocks, ToolExecutionError };

/** @stability unstable */
export const CodingToolkit = Toolkit.merge(ReadOnlyToolkit, WriteToolkit, ProcessToolkit);

/** @stability unstable */
export const ProvidedReadOnlyToolkitLayer = ReadOnlyToolkitLayer.pipe(
  Layer.provide(ToolMiddleware.layer),
  Layer.provide(FileFingerprints.layer),
);

/** @stability unstable */
export const ProvidedCodingToolkitLayer = Layer.mergeAll(
  ReadOnlyToolkitLayer,
  WriteToolkitLayer,
  ProcessToolkitLayer,
).pipe(
  Layer.provide(ToolMiddleware.layer),
  Layer.provide(FileFingerprints.layer),
  Layer.provide(ProcessManager.layer),
);
