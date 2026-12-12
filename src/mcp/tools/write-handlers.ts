import { Effect, FileSystem, Path } from "effect";
import { ChildProcessSpawner } from "effect/process";

import { WorkspaceGuard } from "../../workspace/confinement";
import { FileFingerprints } from "../../workspace/file-fingerprints";
import { ToolMiddleware } from "../middleware/tool-middleware";
import { makeExecutionHandlers } from "./execution-handlers";
import { makeFileMutationHandlers } from "./file-mutation-handlers";
import { WriteToolkit } from "./write-definitions";

export { WriteToolkit };

/** @stability unstable */
export const makeWriteHandlers = (params: {
  readonly guard: WorkspaceGuard["Service"];
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly middleware: ToolMiddleware["Service"];
  readonly fingerprints: FileFingerprints["Service"];
}) => ({
  ...makeFileMutationHandlers(params),
  ...makeExecutionHandlers(params),
});

/** @stability unstable */
export const WriteToolkitLayer = WriteToolkit.toLayer(
  Effect.gen(function* () {
    const guard = yield* WorkspaceGuard;
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const middleware = yield* ToolMiddleware;
    const fingerprints = yield* FileFingerprints;
    return WriteToolkit.of(
      makeWriteHandlers({ guard, fs, pathService, spawner, middleware, fingerprints }),
    );
  }),
);
