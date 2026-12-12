import { Effect, Layer } from "effect";
import { McpServer } from "effect/ai";

import { CodingToolDepsLayer, ReadOnlyToolDepsLayer } from "./tools/tool-layers";
import {
  CodingToolkit,
  CodingToolkitHandlersLayer,
  ReadOnlyToolkit,
  ReadOnlyToolkitHandlersLayer,
  toMcpContentBlocks,
} from "./tools/toolkits";
import {
  buildLiveWorkspaceSnapshot,
  loadLiveSnapshotDeps,
  type SnapshotBaseServices,
} from "./tools/workspace-snapshot";

const workspaceInfoResourceLayer = Layer.unwrap(
  loadLiveSnapshotDeps.pipe(
    Effect.map((deps) =>
      McpServer.resource({
        uri: "workspace://info",
        name: "Workspace Info",
        description:
          "Live workspace snapshot: git status, package scripts, active processes, recent checkpoints, tasks, and progress.",
        mimeType: "text/plain",
        content: buildLiveWorkspaceSnapshot(deps),
      }),
    ),
  ),
);

const MULTIMODAL_CONTENT_MAPPERS = {
  read: toMcpContentBlocks,
  read_many: toMcpContentBlocks,
} as const;

/**
 * Builds the shared MCP registrations layer (toolkit + `workspace://info` resource)
 * backed by a single live dependency graph per server instance.
 *
 * @stability unstable
 */
export const makeWorkspaceRegistrations = <E>(params: {
  readonly readOnly: boolean;
  readonly baseLayer: Layer.Layer<SnapshotBaseServices, E>;
}) => {
  if (params.readOnly) {
    const sharedDeps = ReadOnlyToolDepsLayer.pipe(Layer.provideMerge(params.baseLayer));
    const toolkitReg = McpServer.toolkit(ReadOnlyToolkit, {
      content: MULTIMODAL_CONTENT_MAPPERS,
    }).pipe(Layer.provide(ReadOnlyToolkitHandlersLayer));
    return Layer.mergeAll(toolkitReg, workspaceInfoResourceLayer).pipe(Layer.provide(sharedDeps));
  }

  const sharedDeps = CodingToolDepsLayer.pipe(Layer.provideMerge(params.baseLayer));
  const toolkitReg = McpServer.toolkit(CodingToolkit, {
    content: MULTIMODAL_CONTENT_MAPPERS,
  }).pipe(Layer.provide(CodingToolkitHandlersLayer));
  return Layer.mergeAll(toolkitReg, workspaceInfoResourceLayer).pipe(Layer.provide(sharedDeps));
};
