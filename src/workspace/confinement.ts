import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import {
  detectSupportedImageMimeTypeFromFile,
  type EditOperations,
  type GrepOperations,
  type LsOperations,
  type ReadOperations,
  type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { Context, Effect, Layer } from "effect";

import { WorkspacePathError } from "./errors";
import {
  assertSafeFindPattern,
  isEnoent,
  moveContainedPath,
  type MoveOptions,
  removeContainedPath,
  type RemoveOptions,
  resolveContainedPathSync,
  type ResolvePathOptions,
  toWorkspaceError,
} from "./fs-ops";

export {
  assertSafeFindPattern,
  resolveContainedPathSync,
  WorkspacePathError,
  type MoveOptions,
  type RemoveOptions,
  type ResolvePathOptions,
};

export interface ConfinedOperations {
  readonly read: ReadOperations;
  readonly write: WriteOperations;
  readonly edit: EditOperations;
  readonly ls: LsOperations;
  readonly grep: GrepOperations;
}

type PathAsserter = (targetPath: string, options?: ResolvePathOptions) => Promise<string>;

const makeReadOperations = (assertPath: PathAsserter): ReadOperations => ({
  readFile: async (absolutePath) => fs.readFile(await assertPath(absolutePath)),
  access: async (absolutePath) => fs.access(await assertPath(absolutePath), constants.R_OK),
  detectImageMimeType: async (absolutePath) =>
    detectSupportedImageMimeTypeFromFile(await assertPath(absolutePath)),
});

const makeWriteOperations = (assertPath: PathAsserter): WriteOperations => ({
  writeFile: async (absolutePath, content) => {
    const safePath = await assertPath(absolutePath, { allowMissingLeaf: true });
    await fs.writeFile(safePath, content, "utf8");
  },
  mkdir: async (dir) => {
    const safeDir = await assertPath(dir, { allowMissingLeaf: true });
    await fs.mkdir(safeDir, { recursive: true });
  },
});

const makeEditOperations = (assertPath: PathAsserter): EditOperations => ({
  readFile: async (absolutePath) => fs.readFile(await assertPath(absolutePath)),
  writeFile: async (absolutePath, content) => {
    const safePath = await assertPath(absolutePath, { allowMissingLeaf: true });
    await fs.writeFile(safePath, content, "utf8");
  },
  access: async (absolutePath) =>
    fs.access(await assertPath(absolutePath), constants.R_OK | constants.W_OK),
});

const makeLsOperations = (assertPath: PathAsserter): LsOperations => ({
  exists: async (absolutePath) => {
    const safePath = await assertPath(absolutePath, { allowMissingLeaf: true });
    try {
      await fs.access(safePath);
      return true;
    } catch (error) {
      if (isEnoent(error)) {
        return false;
      }
      throw error;
    }
  },
  stat: async (absolutePath) => fs.stat(await assertPath(absolutePath)),
  readdir: async (absolutePath) => fs.readdir(await assertPath(absolutePath)),
});

const makeGrepOperations = (assertPath: PathAsserter): GrepOperations => ({
  isDirectory: async (absolutePath) =>
    (await fs.stat(await assertPath(absolutePath))).isDirectory(),
});

export const createConfinedOperations = (rootRealPath: string): ConfinedOperations => {
  const assertPath: PathAsserter = (targetPath, options) =>
    resolveContainedPathSync(rootRealPath, targetPath, options);

  return {
    read: makeReadOperations(assertPath),
    write: makeWriteOperations(assertPath),
    edit: makeEditOperations(assertPath),
    ls: makeLsOperations(assertPath),
    grep: makeGrepOperations(assertPath),
  };
};

const makeWorkspaceGuardService = Effect.fn("WorkspaceGuard.make")(function* (cwd: string) {
  const rootRealPath = yield* Effect.tryPromise({
    try: () => fs.realpath(path.resolve(cwd)),
    catch: (error) =>
      new WorkspacePathError({
        path: cwd,
        root: cwd,
        message: `Failed to resolve workspace root '${cwd}': ${String(error)}`,
      }),
  });

  const operations = createConfinedOperations(rootRealPath);

  const resolveContainedPath = Effect.fn("WorkspaceGuard.resolveContainedPath")(function* (
    targetPath: string,
    options?: ResolvePathOptions,
  ) {
    return yield* Effect.tryPromise({
      try: () => resolveContainedPathSync(rootRealPath, targetPath, options),
      catch: (error) => toWorkspaceError(rootRealPath, targetPath, error),
    });
  });

  const assertFindPattern = Effect.fn("WorkspaceGuard.assertFindPattern")(function* (
    pattern: string,
  ) {
    return yield* Effect.try({
      try: () => assertSafeFindPattern(rootRealPath, pattern),
      catch: (error) => toWorkspaceError(rootRealPath, pattern, error),
    });
  });

  return WorkspaceGuard.of({
    rootRealPath,
    operations,
    resolveContainedPath,
    assertFindPattern,
    movePath: (sourcePath, destinationPath, options) =>
      moveContainedPath(rootRealPath, sourcePath, destinationPath, options),
    removePath: (targetPath, options) => removeContainedPath(rootRealPath, targetPath, options),
  });
});

export class WorkspaceGuard extends Context.Service<
  WorkspaceGuard,
  {
    readonly rootRealPath: string;
    readonly operations: ConfinedOperations;
    readonly resolveContainedPath: (
      targetPath: string,
      options?: ResolvePathOptions,
    ) => Effect.Effect<string, WorkspacePathError>;
    readonly assertFindPattern: (pattern: string) => Effect.Effect<string, WorkspacePathError>;
    readonly movePath: (
      sourcePath: string,
      destinationPath: string,
      options?: MoveOptions,
    ) => Effect.Effect<{ readonly from: string; readonly to: string }, WorkspacePathError>;
    readonly removePath: (
      targetPath: string,
      options?: RemoveOptions,
    ) => Effect.Effect<string, WorkspacePathError>;
  }
>()("gemini-web-harness-mcp/workspace/WorkspaceGuard") {
  static readonly layer = (cwd: string): Layer.Layer<WorkspaceGuard, WorkspacePathError> =>
    Layer.effect(WorkspaceGuard, makeWorkspaceGuardService(cwd));
}
