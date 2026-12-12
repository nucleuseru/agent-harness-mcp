import { Layer } from "effect";
import { Toolkit } from "effect/ai";

import { toMcpContentBlocks } from "./agent-tool-adapter";
import { BrowserToolkit, BrowserToolkitLayer } from "./browser-handlers";
import { CodeIntelToolkit, CodeIntelToolkitLayer } from "./code-intel-handlers";
import { ProcessToolkit, ProcessToolkitLayer } from "./process-handlers";
import {
  ReadOnlyToolkit as CoreReadOnlyToolkit,
  ReadOnlyToolkitLayer as CoreReadOnlyToolkitLayer,
  ToolExecutionError,
} from "./read-handlers";
import { CodingToolDepsLayer, ReadOnlyToolDepsLayer } from "./tool-layers";
import {
  CodingWorkspaceToolkit,
  CodingWorkspaceToolkitLayer,
  ReadOnlyWorkspaceToolkit,
  ReadOnlyWorkspaceToolkitLayer,
} from "./workspace-handlers";
import { WriteToolkit, WriteToolkitLayer } from "./write-handlers";

export { toMcpContentBlocks, ToolExecutionError };

/** @stability unstable */
export const ReadOnlyToolkit = Toolkit.merge(
  CoreReadOnlyToolkit,
  ReadOnlyWorkspaceToolkit,
  CodeIntelToolkit,
);

/** @stability unstable */
export const CodingToolkit = Toolkit.merge(
  CoreReadOnlyToolkit,
  CodingWorkspaceToolkit,
  CodeIntelToolkit,
  WriteToolkit,
  ProcessToolkit,
  BrowserToolkit,
);

/** @stability unstable */
export const ReadOnlyToolkitHandlersLayer = Layer.mergeAll(
  CoreReadOnlyToolkitLayer,
  ReadOnlyWorkspaceToolkitLayer,
  CodeIntelToolkitLayer,
);

/** @stability unstable */
export const CodingToolkitHandlersLayer = Layer.mergeAll(
  CoreReadOnlyToolkitLayer,
  CodingWorkspaceToolkitLayer,
  CodeIntelToolkitLayer,
  WriteToolkitLayer,
  ProcessToolkitLayer,
  BrowserToolkitLayer,
);

/** @stability unstable */
export const ProvidedReadOnlyToolkitLayer = ReadOnlyToolkitHandlersLayer.pipe(
  Layer.provide(ReadOnlyToolDepsLayer),
);

/** @stability unstable */
export const ProvidedCodingToolkitLayer = CodingToolkitHandlersLayer.pipe(
  Layer.provide(CodingToolDepsLayer),
);
