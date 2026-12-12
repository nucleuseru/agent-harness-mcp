import { createEditTool, createWriteTool } from "@earendil-works/pi-coding-agent";
import { Effect, type FileSystem, Option, type Path } from "effect";

import { applyAtomicMultiEdit } from "../../fs/multi-edit";
import type { ShadowCheckpointService } from "../../git/shadow-checkpoint";
import type { WorkspaceGuard } from "../../workspace/confinement";
import type { FileFingerprints } from "../../workspace/file-fingerprints";
import type { ToolMiddleware } from "../middleware/tool-middleware";
import { type ExecutableAgentTool, executeAgentTool } from "./agent-tool-adapter";
import { mapToolError } from "./read-definitions";
import type {
  DeleteFileParams,
  EditParams,
  MoveFileParams,
  MultiEditParams,
  WriteParams,
} from "./write-definitions";

interface MutationDeps {
  readonly guard: WorkspaceGuard["Service"];
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly middleware: ToolMiddleware["Service"];
  readonly fingerprints: FileFingerprints["Service"];
  readonly checkpoints: Option.Option<ShadowCheckpointService>;
}

const maybeAutoCheckpoint = (
  checkpoints: Option.Option<ShadowCheckpointService>,
  reason: string,
): Effect.Effect<void> =>
  Option.isSome(checkpoints)
    ? checkpoints.value.autoCheckpoint(reason).pipe(Effect.asVoid)
    : Effect.void;

const makePathMutationHandlers = ({
  guard,
  pathService,
  middleware: mw,
  fingerprints,
  checkpoints,
}: MutationDeps) => ({
  move_file: mw.text(
    "move_file",
    Effect.fn("McpTools.move_file")(function* (params: typeof MoveFileParams.Type) {
      const result = yield* guard
        .movePath(params.source, params.destination, { overwrite: params.overwrite ?? false })
        .pipe(Effect.mapError(mapToolError("move_file")));
      yield* fingerprints.forget(pathService.resolve(guard.rootRealPath, result.from));
      yield* fingerprints.record(pathService.resolve(guard.rootRealPath, result.to));
      return `Moved '${result.from}' to '${result.to}'.`;
    }),
  ),
  delete_file: mw.text(
    "delete_file",
    Effect.fn("McpTools.delete_file")(function* (params: typeof DeleteFileParams.Type) {
      yield* maybeAutoCheckpoint(checkpoints, `delete_file ${params.path}`);
      const deleted = yield* guard
        .removePath(params.path, { recursive: params.recursive ?? false })
        .pipe(Effect.mapError(mapToolError("delete_file")));
      yield* fingerprints.forget(pathService.resolve(guard.rootRealPath, deleted));
      return `Deleted '${deleted}'.`;
    }),
  ),
});

const executeFreshWrite = <P extends Record<string, unknown> & { readonly path: string }>(input: {
  readonly toolName: string;
  readonly agentTool: ExecutableAgentTool<P>;
  readonly guard: WorkspaceGuard["Service"];
  readonly fingerprints: FileFingerprints["Service"];
  readonly params: P;
  readonly allowMissingLeaf: boolean;
}) =>
  Effect.gen(function* () {
    const { toolName, agentTool, guard, fingerprints, params, allowMissingLeaf } = input;
    const safePath = yield* guard
      .resolveContainedPath(params.path, { allowMissingLeaf, intent: "write" })
      .pipe(Effect.mapError(mapToolError(toolName)));
    yield* fingerprints
      .assertFresh(safePath, params.path, { allowMissing: allowMissingLeaf })
      .pipe(Effect.mapError(mapToolError(toolName)));
    const result = yield* executeAgentTool({ toolName, agentTool, guard, params });
    yield* fingerprints.record(safePath);
    return result;
  });

/** @stability unstable */
export const makeFileMutationHandlers = (deps: MutationDeps) => {
  const { guard, fs, pathService, middleware: mw, fingerprints } = deps;
  const writeTool = createWriteTool(guard.rootRealPath, { operations: guard.operations.write });
  const editTool = createEditTool(guard.rootRealPath, { operations: guard.operations.edit });

  return {
    write: mw.text(
      "write",
      Effect.fn("McpTools.write")(function* (params: typeof WriteParams.Type) {
        return yield* executeFreshWrite({
          toolName: "write",
          agentTool: writeTool,
          guard,
          fingerprints,
          params,
          allowMissingLeaf: true,
        });
      }),
    ),
    edit: mw.text(
      "edit",
      Effect.fn("McpTools.edit")(function* (params: typeof EditParams.Type) {
        return yield* executeFreshWrite({
          toolName: "edit",
          agentTool: editTool,
          guard,
          fingerprints,
          params,
          allowMissingLeaf: false,
        });
      }),
    ),
    multi_edit: mw.text(
      "multi_edit",
      Effect.fn("McpTools.multi_edit")(function* (params: typeof MultiEditParams.Type) {
        yield* maybeAutoCheckpoint(deps.checkpoints, `multi_edit (${params.files.length} file(s))`);
        return yield* applyAtomicMultiEdit({
          fs,
          pathService,
          guard,
          files: params.files,
          fingerprints,
        }).pipe(Effect.mapError(mapToolError("multi_edit")));
      }),
    ),
    ...makePathMutationHandlers(deps),
  };
};
