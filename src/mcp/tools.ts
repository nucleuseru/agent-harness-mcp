import {
  createBashTool,
  createEditTool,
  createLocalBashOperations,
  createWriteTool,
} from "@earendil-works/pi-coding-agent";
import { Effect } from "effect";
import { ChildProcessSpawner } from "effect/process";

import { WorkspaceGuard } from "../workspace/confinement";
import { applyAtomicMultiEdit } from "../workspace/multi-edit";
import { runWorkspaceVerification } from "../workspace/verify";
import { executeAgentTool, makeReadOnlyHandlers, toMcpContentBlocks } from "./read-tools";
import {
  type BashParams,
  CodingToolkit,
  type DeleteFileParams,
  type EditParams,
  type MoveFileParams,
  type MultiEditParams,
  ReadOnlyToolkit,
  ToolExecutionError,
  type VerifyParams,
  type WriteParams,
} from "./tool-definitions";

export { CodingToolkit, ReadOnlyToolkit, toMcpContentBlocks, ToolExecutionError };

const mapToolError =
  (tool: string) =>
  (error: { readonly message: string }): ToolExecutionError =>
    new ToolExecutionError({ tool, message: error.message });

export const ReadOnlyToolkitLayer = ReadOnlyToolkit.toLayer(
  Effect.gen(function* () {
    const guard = yield* WorkspaceGuard;
    return ReadOnlyToolkit.of(makeReadOnlyHandlers(guard));
  }),
);

const makeFileMutationHandlers = (guard: WorkspaceGuard["Service"]) => {
  const writeTool = createWriteTool(guard.rootRealPath, { operations: guard.operations.write });
  const editTool = createEditTool(guard.rootRealPath, { operations: guard.operations.edit });

  return {
    write: Effect.fn("McpTools.write")(function* (params: typeof WriteParams.Type) {
      return yield* executeAgentTool("write", writeTool, guard, params, {
        pathToCheck: params.path,
        allowMissingLeaf: true,
      });
    }),
    edit: Effect.fn("McpTools.edit")(function* (params: typeof EditParams.Type) {
      return yield* executeAgentTool("edit", editTool, guard, params, { pathToCheck: params.path });
    }),
    multi_edit: Effect.fn("McpTools.multi_edit")(function* (params: typeof MultiEditParams.Type) {
      return yield* applyAtomicMultiEdit(guard, params.files).pipe(
        Effect.mapError(mapToolError("multi_edit")),
      );
    }),
    move_file: Effect.fn("McpTools.move_file")(function* (params: typeof MoveFileParams.Type) {
      const result = yield* guard
        .movePath(params.source, params.destination, { overwrite: params.overwrite ?? false })
        .pipe(Effect.mapError(mapToolError("move_file")));
      return `Moved '${result.from}' to '${result.to}'.`;
    }),
    delete_file: Effect.fn("McpTools.delete_file")(function* (
      params: typeof DeleteFileParams.Type,
    ) {
      const deleted = yield* guard
        .removePath(params.path, { recursive: params.recursive ?? false })
        .pipe(Effect.mapError(mapToolError("delete_file")));
      return `Deleted '${deleted}'.`;
    }),
  };
};

const makeExecutionHandlers = (
  guard: WorkspaceGuard["Service"],
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) => {
  const bashTool = createBashTool(guard.rootRealPath, { operations: createLocalBashOperations() });

  return {
    verify: Effect.fn("McpTools.verify")(function* (params: typeof VerifyParams.Type) {
      return yield* runWorkspaceVerification(guard, params).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError(mapToolError("verify")),
      );
    }),
    bash: Effect.fn("McpTools.bash")(function* (params: typeof BashParams.Type) {
      return yield* executeAgentTool("bash", bashTool, guard, params);
    }),
  };
};

export const CodingToolkitLayer = CodingToolkit.toLayer(
  Effect.gen(function* () {
    const guard = yield* WorkspaceGuard;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return CodingToolkit.of({
      ...makeReadOnlyHandlers(guard),
      ...makeFileMutationHandlers(guard),
      ...makeExecutionHandlers(guard, spawner),
    });
  }),
);
