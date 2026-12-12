import { Effect, type FileSystem, Option, type Path } from "effect";
import type { ChildProcessSpawner } from "effect/process";

import type { ShadowCheckpointService } from "../../git/shadow-checkpoint";
import { runWorkspaceBash } from "../../workspace/bash";
import type { WorkspaceGuard } from "../../workspace/confinement";
import type { CommandSandboxService } from "../../workspace/sandbox";
import { runWorkspaceVerification } from "../../workspace/verify";
import type { ToolMiddleware } from "../middleware/tool-middleware";
import { mapToolError } from "./read-definitions";
import { type BashParams, type VerifyParams, WriteToolkit } from "./write-definitions";

export { WriteToolkit };

/** @stability unstable */
export interface ExecutionHandlerDeps {
  readonly guard: WorkspaceGuard["Service"];
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly middleware: ToolMiddleware["Service"];
  readonly envAllowlist: ReadonlyArray<string>;
  readonly defaultTimeoutSeconds: number | undefined;
  readonly sandbox: Option.Option<CommandSandboxService>;
  readonly checkpoints: Option.Option<ShadowCheckpointService>;
}

const toPrepareCommand = (sandbox: Option.Option<CommandSandboxService>) =>
  sandbox.pipe(
    Option.map((sb) => (cmd: string) => sb.prepareCommand(cmd)),
    Option.getOrUndefined,
  );

const makeVerifyHandler = (deps: ExecutionHandlerDeps) =>
  deps.middleware.text(
    "verify",
    Effect.fn("McpTools.verify")(function* (input: typeof VerifyParams.Type) {
      return yield* runWorkspaceVerification({
        fs: deps.fs,
        pathService: deps.pathService,
        spawner: deps.spawner,
        guard: deps.guard,
        options: {
          ...input,
          prepareCommand: toPrepareCommand(deps.sandbox),
        },
        envAllowlist: deps.envAllowlist,
      }).pipe(Effect.mapError(mapToolError("verify")));
    }),
  );

const makeBashHandler = (deps: ExecutionHandlerDeps) =>
  deps.middleware.text(
    "bash",
    Effect.fn("McpTools.bash")(function* (input: typeof BashParams.Type) {
      if (Option.isSome(deps.checkpoints)) {
        yield* deps.checkpoints.value.autoCheckpoint("bash");
      }
      return yield* runWorkspaceBash({
        spawner: deps.spawner,
        cwd: deps.guard.rootRealPath,
        command: input.command,
        timeoutSeconds: input.timeout ?? deps.defaultTimeoutSeconds,
        envAllowlist: deps.envAllowlist,
        prepareCommand: toPrepareCommand(deps.sandbox),
      }).pipe(Effect.mapError(mapToolError("bash")));
    }),
  );

/** @stability unstable */
export const makeExecutionHandlers = (deps: ExecutionHandlerDeps) => ({
  verify: makeVerifyHandler(deps),
  bash: makeBashHandler(deps),
});
