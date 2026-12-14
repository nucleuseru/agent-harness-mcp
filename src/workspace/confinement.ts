import { Context, Effect, FileSystem, Layer, Path } from "effect";

import { resolveContainedPath, type ResolvePathOptions } from "../fs/ops";
import { WorkspacePathError } from "../shared/errors";

export { WorkspacePathError, type ResolvePathOptions };

const makeWorkspaceGuardService = Effect.fn("WorkspaceGuard.make")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;

  const rootRealPath = yield* fs.realPath(pathService.resolve(cwd)).pipe(
    Effect.mapError((error) =>
      WorkspacePathError.make({
        path: cwd,
        root: cwd,
        message: `Failed to resolve workspace root '${cwd}': ${String(error)}`,
      }),
    ),
  );

  return WorkspaceGuard.of({
    rootRealPath,
    resolveContainedPath: (targetPath, opts) =>
      resolveContainedPath({
        fs,
        pathService,
        rootRealPath,
        targetPath,
        options: opts,
      }),
  });
});

interface WorkspaceGuardService {
  readonly rootRealPath: string;
  readonly resolveContainedPath: (
    targetPath: string,
    options?: ResolvePathOptions,
  ) => Effect.Effect<string, WorkspacePathError>;
}

/** @stability unstable */
export class WorkspaceGuard extends Context.Service<WorkspaceGuard, WorkspaceGuardService>()(
  "agent-harness-mcp/workspace/confinement/WorkspaceGuard",
) {
  /** @stability unstable */
  static readonly layer = (
    cwd: string,
  ): Layer.Layer<WorkspaceGuard, WorkspacePathError, FileSystem.FileSystem | Path.Path> =>
    Layer.effect(WorkspaceGuard, makeWorkspaceGuardService(cwd));
}
