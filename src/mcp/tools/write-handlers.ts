import {
  createBashTool,
  createEditTool,
  createLocalBashOperations,
  createWriteTool,
} from "@earendil-works/pi-coding-agent";
import { Effect, FileSystem, Path } from "effect";
import { ChildProcessSpawner } from "effect/process";

import { applyAtomicMultiEdit } from "../../fs/multi-edit";
import { WorkspaceGuard } from "../../workspace/confinement";
import { runWorkspaceVerification } from "../../workspace/verify";
import { executeAgentTool } from "./agent-tool-adapter";
import { ToolExecutionError } from "./read-definitions";
import {
  type BashParams,
  type DeleteFileParams,
  type EditParams,
  type MoveFileParams,
  type MultiEditParams,
  type VerifyParams,
  type WriteParams,
  WriteToolkit,
} from "./write-definitions";

export { WriteToolkit };

const mapToolError =
  (tool: string) =>
  (error: { readonly message: string }): ToolExecutionError =>
    ToolExecutionError.make({ tool, message: error.message });

const makePathMutationHandlers = (guard: WorkspaceGuard["Service"]) => ({
  move_file: Effect.fn("McpTools.move_file")(function* (params: typeof MoveFileParams.Type) {
    const result = yield* guard
      .movePath(params.source, params.destination, { overwrite: params.overwrite ?? false })
      .pipe(Effect.mapError(mapToolError("move_file")));
    return `Moved '${result.from}' to '${result.to}'.`;
  }),
  delete_file: Effect.fn("McpTools.delete_file")(function* (params: typeof DeleteFileParams.Type) {
    const deleted = yield* guard
      .removePath(params.path, { recursive: params.recursive ?? false })
      .pipe(Effect.mapError(mapToolError("delete_file")));
    return `Deleted '${deleted}'.`;
  }),
});

const makeFileMutationHandlers = (
  guard: WorkspaceGuard["Service"],
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
) => {
  const writeTool = createWriteTool(guard.rootRealPath, { operations: guard.operations.write });
  const editTool = createEditTool(guard.rootRealPath, { operations: guard.operations.edit });

  return {
    write: Effect.fn("McpTools.write")(function* (params: typeof WriteParams.Type) {
      return yield* executeAgentTool({
        toolName: "write",
        agentTool: writeTool,
        guard,
        params,
        pathToCheck: params.path,
        allowMissingLeaf: true,
      });
    }),
    edit: Effect.fn("McpTools.edit")(function* (params: typeof EditParams.Type) {
      return yield* executeAgentTool({
        toolName: "edit",
        agentTool: editTool,
        guard,
        params,
        pathToCheck: params.path,
      });
    }),
    multi_edit: Effect.fn("McpTools.multi_edit")(function* (params: typeof MultiEditParams.Type) {
      return yield* applyAtomicMultiEdit({ fs, pathService, guard, files: params.files }).pipe(
        Effect.mapError(mapToolError("multi_edit")),
      );
    }),
    ...makePathMutationHandlers(guard),
  };
};

const makeExecutionHandlers = (
  guard: WorkspaceGuard["Service"],
  fs: FileSystem.FileSystem,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) => {
  const bashTool = createBashTool(guard.rootRealPath, { operations: createLocalBashOperations() });

  return {
    verify: Effect.fn("McpTools.verify")(function* (params: typeof VerifyParams.Type) {
      return yield* runWorkspaceVerification({ fs, spawner, guard, options: params }).pipe(
        Effect.mapError(mapToolError("verify")),
      );
    }),
    bash: Effect.fn("McpTools.bash")(function* (params: typeof BashParams.Type) {
      return yield* executeAgentTool({ toolName: "bash", agentTool: bashTool, guard, params });
    }),
  };
};

/** @stability unstable */
export const makeWriteHandlers = (params: {
  readonly guard: WorkspaceGuard["Service"];
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
}) => ({
  ...makeFileMutationHandlers(params.guard, params.fs, params.pathService),
  ...makeExecutionHandlers(params.guard, params.fs, params.spawner),
});

/** @stability unstable */
export const WriteToolkitLayer = WriteToolkit.toLayer(
  Effect.gen(function* () {
    const guard = yield* WorkspaceGuard;
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return WriteToolkit.of(makeWriteHandlers({ guard, fs, pathService, spawner }));
  }),
);
