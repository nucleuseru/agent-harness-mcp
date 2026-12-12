import { Effect, type FileSystem, type Path, String as Str } from "effect";

import { WorkspacePathError } from "../shared/errors";
import { isNotFoundError, resolveContainedPath, toWorkspaceError } from "./ops";

export interface MoveOptions {
  readonly overwrite?: boolean;
}

export interface RemoveOptions {
  readonly recursive?: boolean;
}

const pathExistsLstat = (params: {
  readonly fs: FileSystem.FileSystem;
  readonly rootRealPath: string;
  readonly targetPath: string;
  readonly target: string;
}): Effect.Effect<boolean, WorkspacePathError> =>
  params.fs.lstat(params.target).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      isNotFoundError(error)
        ? Effect.succeed(false)
        : Effect.fail(
            toWorkspaceError({
              rootRealPath: params.rootRealPath,
              targetPath: params.targetPath,
              error,
            }),
          ),
    ),
  );

const validateMoveEndpoints = (params: {
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly sourcePath: string;
  readonly destinationPath: string;
  readonly safeSource: string;
  readonly safeDestination: string;
}): Effect.Effect<void, WorkspacePathError> => {
  const { pathService, rootRealPath, sourcePath, destinationPath, safeSource, safeDestination } =
    params;
  if (safeSource === rootRealPath) {
    return Effect.fail(
      WorkspacePathError.make({
        path: sourcePath,
        root: rootRealPath,
        message: "Cannot move the workspace root directory",
      }),
    );
  }
  if (safeDestination === rootRealPath) {
    return Effect.fail(
      WorkspacePathError.make({
        path: destinationPath,
        root: rootRealPath,
        message: "Cannot overwrite the workspace root directory",
      }),
    );
  }
  if (Str.startsWith(`${safeSource}${pathService.sep}`)(safeDestination)) {
    return Effect.fail(
      WorkspacePathError.make({
        path: destinationPath,
        root: rootRealPath,
        message: `Cannot move '${sourcePath}' inside itself ('${destinationPath}')`,
      }),
    );
  }
  return Effect.void;
};

const prepareMoveDestination = Effect.fnUntraced(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly destinationPath: string;
  readonly safeDestination: string;
  readonly overwrite: boolean;
}) {
  const { fs, pathService, rootRealPath, destinationPath, safeDestination, overwrite } = params;
  const exists = yield* pathExistsLstat({
    fs,
    rootRealPath,
    targetPath: destinationPath,
    target: safeDestination,
  });
  if (!overwrite && exists) {
    return yield* WorkspacePathError.make({
      path: destinationPath,
      root: rootRealPath,
      message: `Destination '${destinationPath}' already exists (set overwrite=true to replace)`,
    });
  }

  const destParent = yield* resolveContainedPath({
    fs,
    pathService,
    rootRealPath,
    targetPath: pathService.dirname(safeDestination),
    options: { allowMissingLeaf: true },
  });

  yield* fs
    .makeDirectory(destParent, { recursive: true })
    .pipe(
      Effect.mapError((error) =>
        toWorkspaceError({ rootRealPath, targetPath: destinationPath, error }),
      ),
    );

  if (overwrite && exists) {
    yield* fs
      .remove(safeDestination, { recursive: true, force: false })
      .pipe(
        Effect.mapError((error) =>
          toWorkspaceError({ rootRealPath, targetPath: destinationPath, error }),
        ),
      );
  }
});

interface MovePathParams {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly sourcePath: string;
  readonly destinationPath: string;
  readonly options?: MoveOptions | undefined;
}

/** @stability unstable */
export const moveContainedPath = Effect.fn("WorkspaceGuard.movePath")(function* (
  params: MovePathParams,
): Effect.fn.Return<{ readonly from: string; readonly to: string }, WorkspacePathError> {
  const { fs, pathService, rootRealPath, sourcePath, destinationPath, options } = params;
  const resolve = (targetPath: string, allowMissingLeaf = false) =>
    resolveContainedPath({
      fs,
      pathService,
      rootRealPath,
      targetPath,
      options: { allowMissingLeaf },
    });

  const safeSource = yield* resolve(sourcePath);
  const safeDestination = yield* resolve(destinationPath, true);

  yield* validateMoveEndpoints({
    pathService,
    rootRealPath,
    sourcePath,
    destinationPath,
    safeSource,
    safeDestination,
  });
  yield* prepareMoveDestination({
    fs,
    pathService,
    rootRealPath,
    destinationPath,
    safeDestination,
    overwrite: options?.overwrite ?? false,
  });

  yield* fs
    .rename(safeSource, safeDestination)
    .pipe(
      Effect.mapError((error) =>
        toWorkspaceError({ rootRealPath, targetPath: destinationPath, error }),
      ),
    );

  return {
    from: pathService.relative(rootRealPath, safeSource),
    to: pathService.relative(rootRealPath, safeDestination),
  };
});

/** @stability unstable */
export const removeContainedPath = Effect.fn("WorkspaceGuard.removePath")(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly targetPath: string;
  readonly options?: RemoveOptions | undefined;
}): Effect.fn.Return<string, WorkspacePathError> {
  const { fs, pathService, rootRealPath, targetPath, options } = params;
  const safeTarget = yield* resolveContainedPath({
    fs,
    pathService,
    rootRealPath,
    targetPath,
  });

  if (safeTarget === rootRealPath) {
    return yield* WorkspacePathError.make({
      path: targetPath,
      root: rootRealPath,
      message: "Cannot delete the workspace root directory",
    });
  }

  const stat = yield* fs
    .lstat(safeTarget)
    .pipe(Effect.mapError((error) => toWorkspaceError({ rootRealPath, targetPath, error })));

  if (stat.type === "Directory" && options?.recursive !== true) {
    return yield* WorkspacePathError.make({
      path: targetPath,
      root: rootRealPath,
      message: `Path '${targetPath}' is a directory (set recursive=true to delete directories)`,
    });
  }

  yield* fs
    .remove(safeTarget, { recursive: stat.type === "Directory", force: false })
    .pipe(Effect.mapError((error) => toWorkspaceError({ rootRealPath, targetPath, error })));

  return pathService.relative(rootRealPath, safeTarget);
});
