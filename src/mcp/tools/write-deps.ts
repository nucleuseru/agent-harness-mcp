import { Effect, FileSystem, Option, Path } from "effect";
import { ChildProcessSpawner } from "effect/process";

import { ShadowCheckpoint } from "../../git/shadow-checkpoint";
import { LspManager } from "../../lsp/manager";
import { DEFAULT_RESOLVED_CONFIG, WorkspaceConfig } from "../../workspace/config";
import { WorkspaceGuard } from "../../workspace/confinement";
import { FileFingerprints } from "../../workspace/file-fingerprints";
import { CommandSandbox } from "../../workspace/sandbox";
import { ToolMiddleware } from "../middleware/tool-middleware";

/** @stability unstable */
export const loadWriteToolDeps = Effect.gen(function* () {
  const guard = yield* WorkspaceGuard;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const middleware = yield* ToolMiddleware;
  const fingerprints = yield* FileFingerprints;
  const maybeConfig = yield* Effect.serviceOption(WorkspaceConfig);
  const config = Option.getOrElse(maybeConfig, () => DEFAULT_RESOLVED_CONFIG);
  const sandbox = yield* Effect.serviceOption(CommandSandbox);
  const checkpoints = yield* Effect.serviceOption(ShadowCheckpoint);
  const lsp = yield* Effect.serviceOption(LspManager);
  return {
    guard,
    fs,
    pathService,
    spawner,
    middleware,
    fingerprints,
    config,
    sandbox,
    checkpoints,
    lsp,
  };
});
