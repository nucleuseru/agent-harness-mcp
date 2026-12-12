import { Effect, type FileSystem, type Path } from "effect";
import type { ChildProcessSpawner } from "effect/process";

import { runWorkspaceBash } from "../../workspace/bash";
import type { WorkspaceGuard } from "../../workspace/confinement";
import { runWorkspaceVerification } from "../../workspace/verify";
import type { ToolMiddleware } from "../middleware/tool-middleware";
import { mapToolError } from "./read-definitions";
import type { BashParams, VerifyParams } from "./write-definitions";

/** @stability unstable */
export const makeExecutionHandlers = (params: {
  readonly guard: WorkspaceGuard["Service"];
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly middleware: ToolMiddleware["Service"];
}) => {
  const { guard, fs, pathService, spawner, middleware: mw } = params;

  return {
    verify: mw.text(
      "verify",
      Effect.fn("McpTools.verify")(function* (input: typeof VerifyParams.Type) {
        return yield* runWorkspaceVerification({
          fs,
          pathService,
          spawner,
          guard,
          options: input,
        }).pipe(Effect.mapError(mapToolError("verify")));
      }),
    ),
    bash: mw.text(
      "bash",
      Effect.fn("McpTools.bash")(function* (input: typeof BashParams.Type) {
        return yield* runWorkspaceBash({
          spawner,
          cwd: guard.rootRealPath,
          command: input.command,
          timeoutSeconds: input.timeout,
        }).pipe(Effect.mapError(mapToolError("bash")));
      }),
    ),
  };
};
