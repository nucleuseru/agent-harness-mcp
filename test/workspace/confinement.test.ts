import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer, Path } from "effect";

import { WorkspaceGuard, WorkspacePathError } from "../../src/workspace/confinement";

const setupGuardFixture = Effect.fn("ConfinementTest.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-confinement-" });
  const workspaceDir = pathService.join(tmpRoot, "workspace");
  const outsideDir = pathService.join(tmpRoot, "outside");

  yield* fs.makeDirectory(pathService.join(workspaceDir, "sub"), { recursive: true });
  yield* fs.makeDirectory(outsideDir, { recursive: true });
  yield* fs.writeFileString(pathService.join(workspaceDir, "hello.txt"), "hello");
  yield* fs.writeFileString(pathService.join(outsideDir, "secret.txt"), "secret");
  yield* fs.symlink(outsideDir, pathService.join(workspaceDir, "escape-link"));

  const services = yield* Layer.build(WorkspaceGuard.layer(workspaceDir));
  const guard = Context.get(services, WorkspaceGuard);
  return { fs, guard, pathService, workspaceDir };
});

layer(NodeServices.layer, { excludeTestServices: true })("WorkspaceGuard valid paths", (it) => {
  it.effect("resolves valid relative and absolute paths inside workspace", () =>
    Effect.gen(function* () {
      const { guard, pathService, workspaceDir } = yield* setupGuardFixture();
      const rel = yield* guard.resolveContainedPath("hello.txt");
      const abs = yield* guard.resolveContainedPath(pathService.join(workspaceDir, "sub"));
      expect(rel).toBe(pathService.join(guard.rootRealPath, "hello.txt"));
      expect(abs).toBe(pathService.join(guard.rootRealPath, "sub"));
    }),
  );

  it.effect("allows missing leaf paths inside existing workspace directories", () =>
    Effect.gen(function* () {
      const { guard, pathService } = yield* setupGuardFixture();
      const resolved = yield* guard.resolveContainedPath("sub/nested/new-file.txt", {
        allowMissingLeaf: true,
      });
      expect(resolved).toBe(pathService.join(guard.rootRealPath, "sub", "nested", "new-file.txt"));
    }),
  );
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "WorkspaceGuard escape prevention",
  (it) => {
    it.effect("rejects parent traversal outside workspace", () =>
      Effect.gen(function* () {
        const { guard } = yield* setupGuardFixture();
        const error = yield* Effect.flip(guard.resolveContainedPath("../outside/secret.txt"));
        expect(error).toBeInstanceOf(WorkspacePathError);
      }),
    );

    it.effect("rejects symlinks pointing outside workspace", () =>
      Effect.gen(function* () {
        const { guard } = yield* setupGuardFixture();
        const error = yield* Effect.flip(guard.resolveContainedPath("escape-link/secret.txt"));
        expect(error).toBeInstanceOf(WorkspacePathError);
      }),
    );

    it.effect("rejects missing leaf paths under symlinks pointing outside workspace", () =>
      Effect.gen(function* () {
        const { guard } = yield* setupGuardFixture();
        const error = yield* Effect.flip(
          guard.resolveContainedPath("escape-link/new-dir/evil.txt", {
            allowMissingLeaf: true,
          }),
        );
        expect(error).toBeInstanceOf(WorkspacePathError);
      }),
    );
  },
);

layer(NodeServices.layer, { excludeTestServices: true })(
  "WorkspaceGuard find patterns and root protection",
  (it) => {
    it.effect("rejects absolute and parent-traversal find patterns", () =>
      Effect.gen(function* () {
        const { guard } = yield* setupGuardFixture();
        const absErr = yield* Effect.flip(guard.assertFindPattern("/etc/**"));
        const relErr = yield* Effect.flip(guard.assertFindPattern("../outside/*.txt"));
        const valid = yield* guard.assertFindPattern("sub/**/*.txt");
        expect(absErr).toBeInstanceOf(WorkspacePathError);
        expect(relErr).toBeInstanceOf(WorkspacePathError);
        expect(valid).toBe("sub/**/*.txt");
      }),
    );

    it.effect("prevents deleting or moving the workspace root", () =>
      Effect.gen(function* () {
        const { guard } = yield* setupGuardFixture();
        const rmErr = yield* Effect.flip(guard.removePath(".", { recursive: true }));
        const mvErr = yield* Effect.flip(guard.movePath(".", "sub/root"));
        expect(rmErr).toBeInstanceOf(WorkspacePathError);
        expect(mvErr).toBeInstanceOf(WorkspacePathError);
      }),
    );
  },
);

layer(NodeServices.layer, { excludeTestServices: true })(
  "WorkspaceGuard symlink entry mutations",
  (it) => {
    it.effect("moves and removes symlinks themselves without mutating target files", () =>
      Effect.gen(function* () {
        const { fs, guard, pathService } = yield* setupGuardFixture();
        const realFile = pathService.join(guard.rootRealPath, "real.txt");
        yield* fs.writeFileString(realFile, "keep");
        yield* fs.symlink(realFile, pathService.join(guard.rootRealPath, "in-link"));
        yield* fs.symlink(
          pathService.join(guard.rootRealPath, "missing.txt"),
          pathService.join(guard.rootRealPath, "dangling-link"),
        );

        const moved = yield* guard.movePath("in-link", "sub/moved-link");
        expect(moved).toEqual({ from: "in-link", to: pathService.join("sub", "moved-link") });
        const movedStat = yield* fs.lstat(
          pathService.join(guard.rootRealPath, "sub", "moved-link"),
        );
        expect(movedStat.type).toBe("SymbolicLink");

        yield* guard.removePath("sub/moved-link");
        yield* guard.removePath("dangling-link");
        const realContent = yield* fs.readFileString(realFile, "utf8");
        expect(realContent).toBe("keep");
      }),
    );

    it.effect("blocks protected-target symlinks and escaping parent symlink mutations", () =>
      Effect.gen(function* () {
        const { fs, guard, pathService } = yield* setupGuardFixture();
        const envFile = pathService.join(guard.rootRealPath, ".env");
        yield* fs.writeFileString(envFile, "SECRET=1");
        yield* fs.symlink(envFile, pathService.join(guard.rootRealPath, "env-link"));

        const rmProtected = yield* Effect.flip(guard.removePath("env-link"));
        const mvProtected = yield* Effect.flip(guard.movePath("env-link", "plain.txt"));
        const rmEscapeParent = yield* Effect.flip(guard.removePath("escape-link/secret.txt"));
        const mvEscapeParent = yield* Effect.flip(guard.movePath("hello.txt", "escape-link/p.txt"));
        expect(rmProtected).toBeInstanceOf(WorkspacePathError);
        expect(mvProtected).toBeInstanceOf(WorkspacePathError);
        expect(rmEscapeParent).toBeInstanceOf(WorkspacePathError);
        expect(mvEscapeParent).toBeInstanceOf(WorkspacePathError);
        const envContent = yield* fs.readFileString(envFile, "utf8");
        expect(envContent).toBe("SECRET=1");
      }),
    );
  },
);
