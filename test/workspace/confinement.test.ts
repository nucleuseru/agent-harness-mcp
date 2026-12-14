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

    it.effect("blocks writes to protected files like .env", () =>
      Effect.gen(function* () {
        const { guard } = yield* setupGuardFixture();
        const error = yield* Effect.flip(
          guard.resolveContainedPath(".env", { allowMissingLeaf: true, intent: "write" }),
        );
        expect(error).toBeInstanceOf(WorkspacePathError);
      }),
    );
  },
);
