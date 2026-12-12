import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { WorkspaceGuard, WorkspacePathError } from "../src/workspace/confinement";

let tmpRoot = "";
let workspaceDir = "";
let outsideDir = "";

const setupFixture = async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gwh-confinement-"));
  workspaceDir = path.join(tmpRoot, "workspace");
  outsideDir = path.join(tmpRoot, "outside");
  await fs.mkdir(path.join(workspaceDir, "sub"), { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.writeFile(path.join(workspaceDir, "hello.txt"), "hello", "utf8");
  await fs.writeFile(path.join(outsideDir, "secret.txt"), "secret", "utf8");
  await fs.symlink(outsideDir, path.join(workspaceDir, "escape-link"));
};

const cleanupFixture = async () => {
  if (tmpRoot !== "") {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
};

describe("WorkspaceGuard valid paths", () => {
  beforeEach(setupFixture);
  afterEach(cleanupFixture);

  it.effect("resolves valid relative and absolute paths inside workspace", () =>
    Effect.gen(function* () {
      const guard = yield* WorkspaceGuard;
      const rel = yield* guard.resolveContainedPath("hello.txt");
      const abs = yield* guard.resolveContainedPath(path.join(workspaceDir, "sub"));
      expect(rel).toBe(path.join(guard.rootRealPath, "hello.txt"));
      expect(abs).toBe(path.join(guard.rootRealPath, "sub"));
    }).pipe(Effect.provide(WorkspaceGuard.layer(workspaceDir))),
  );

  it.effect("allows missing leaf paths inside existing workspace directories", () =>
    Effect.gen(function* () {
      const guard = yield* WorkspaceGuard;
      const resolved = yield* guard.resolveContainedPath("sub/nested/new-file.txt", {
        allowMissingLeaf: true,
      });
      expect(resolved).toBe(path.join(guard.rootRealPath, "sub", "nested", "new-file.txt"));
    }).pipe(Effect.provide(WorkspaceGuard.layer(workspaceDir))),
  );
});

describe("WorkspaceGuard escape prevention", () => {
  beforeEach(setupFixture);
  afterEach(cleanupFixture);

  it.effect("rejects parent traversal outside workspace", () =>
    Effect.gen(function* () {
      const guard = yield* WorkspaceGuard;
      const error = yield* Effect.flip(guard.resolveContainedPath("../outside/secret.txt"));
      expect(error).toBeInstanceOf(WorkspacePathError);
    }).pipe(Effect.provide(WorkspaceGuard.layer(workspaceDir))),
  );

  it.effect("rejects symlinks pointing outside workspace", () =>
    Effect.gen(function* () {
      const guard = yield* WorkspaceGuard;
      const error = yield* Effect.flip(guard.resolveContainedPath("escape-link/secret.txt"));
      expect(error).toBeInstanceOf(WorkspacePathError);
    }).pipe(Effect.provide(WorkspaceGuard.layer(workspaceDir))),
  );

  it.effect("rejects missing leaf paths under symlinks pointing outside workspace", () =>
    Effect.gen(function* () {
      const guard = yield* WorkspaceGuard;
      const error = yield* Effect.flip(
        guard.resolveContainedPath("escape-link/new-dir/evil.txt", {
          allowMissingLeaf: true,
        }),
      );
      expect(error).toBeInstanceOf(WorkspacePathError);
    }).pipe(Effect.provide(WorkspaceGuard.layer(workspaceDir))),
  );
});

describe("WorkspaceGuard find patterns and root protection", () => {
  beforeEach(setupFixture);
  afterEach(cleanupFixture);

  it.effect("rejects absolute and parent-traversal find patterns", () =>
    Effect.gen(function* () {
      const guard = yield* WorkspaceGuard;
      const absErr = yield* Effect.flip(guard.assertFindPattern("/etc/**"));
      const relErr = yield* Effect.flip(guard.assertFindPattern("../outside/*.txt"));
      const valid = yield* guard.assertFindPattern("sub/**/*.txt");
      expect(absErr).toBeInstanceOf(WorkspacePathError);
      expect(relErr).toBeInstanceOf(WorkspacePathError);
      expect(valid).toBe("sub/**/*.txt");
    }).pipe(Effect.provide(WorkspaceGuard.layer(workspaceDir))),
  );

  it.effect("prevents deleting or moving the workspace root", () =>
    Effect.gen(function* () {
      const guard = yield* WorkspaceGuard;
      const rmErr = yield* Effect.flip(guard.removePath(".", { recursive: true }));
      const mvErr = yield* Effect.flip(guard.movePath(".", "sub/root"));
      expect(rmErr).toBeInstanceOf(WorkspacePathError);
      expect(mvErr).toBeInstanceOf(WorkspacePathError);
    }).pipe(Effect.provide(WorkspaceGuard.layer(workspaceDir))),
  );
});
