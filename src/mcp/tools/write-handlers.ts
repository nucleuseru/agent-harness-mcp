import { Effect, FileSystem, Option, Path } from "effect";
import { ChildProcessSpawner } from "effect/process";

import { ShadowCheckpoint, type ShadowCheckpointService } from "../../git/shadow-checkpoint";
import {
  DEFAULT_RESOLVED_CONFIG,
  type ResolvedHarnessConfig,
  WorkspaceConfig,
} from "../../workspace/config";
import { WorkspaceGuard } from "../../workspace/confinement";
import { FileFingerprints } from "../../workspace/file-fingerprints";
import { CommandSandbox, type CommandSandboxService } from "../../workspace/sandbox";
import { ToolMiddleware } from "../middleware/tool-middleware";
import { makeExecutionHandlers, WriteToolkit } from "./execution-handlers";
import { makeFileMutationHandlers } from "./file-mutation-handlers";

export { WriteToolkit };

/** @stability unstable */
export const makeWriteHandlers = (params: {
  readonly guard: WorkspaceGuard["Service"];
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly middleware: ToolMiddleware["Service"];
  readonly fingerprints: FileFingerprints["Service"];
  readonly config: ResolvedHarnessConfig;
  readonly sandbox: Option.Option<CommandSandboxService>;
  readonly checkpoints: Option.Option<ShadowCheckpointService>;
}) => ({
  ...makeFileMutationHandlers(params),
  ...makeExecutionHandlers({
    guard: params.guard,
    fs: params.fs,
    pathService: params.pathService,
    spawner: params.spawner,
    middleware: params.middleware,
    envAllowlist: params.config.bashEnvAllowlist,
    defaultTimeoutSeconds: params.config.bashDefaultTimeoutSeconds,
    sandbox: params.sandbox,
    checkpoints: params.checkpoints,
  }),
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
    const maybeConfig = yield* Effect.serviceOption(WorkspaceConfig);
    const config = Option.getOrElse(maybeConfig, () => DEFAULT_RESOLVED_CONFIG);
    const sandbox = yield* Effect.serviceOption(CommandSandbox);
    const checkpoints = yield* Effect.serviceOption(ShadowCheckpoint);
    return WriteToolkit.of(
      makeWriteHandlers({
        guard,
        fs,
        pathService,
        spawner,
        middleware,
        fingerprints,
        config,
        sandbox,
        checkpoints,
      }),
    );
  }),
);
