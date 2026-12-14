import { Context, Effect, Layer } from "effect";

import { formatUnknownError } from "../shared/errors";
import { WorkspaceGuard } from "./confinement";
import {
  initializeSandboxManager,
  SandboxError,
  type SandboxRuntimeLoader,
  type SandboxRuntimeModule,
} from "./sandbox-runtime";

export { SandboxError, type SandboxRuntimeLoader, type SandboxRuntimeModule };

export interface CommandSandboxService {
  readonly enabled: boolean;
  readonly prepareCommand: (command: string) => Effect.Effect<string, SandboxError>;
}

const makeCommandSandboxService = Effect.fn("CommandSandbox.make")(function* (params: {
  readonly enabled: boolean;
  readonly loadRuntime?: SandboxRuntimeLoader | undefined;
}) {
  if (!params.enabled) {
    return CommandSandbox.of({
      enabled: false,
      prepareCommand: (command) => Effect.succeed(command),
    });
  }

  const guard = yield* WorkspaceGuard;
  const manager = yield* Effect.acquireRelease(
    initializeSandboxManager({ rootRealPath: guard.rootRealPath, loadRuntime: params.loadRuntime }),
    (mgr) =>
      mgr.reset === undefined
        ? Effect.void
        : Effect.tryPromise({
            try: () => mgr.reset?.() ?? Promise.resolve(),
            catch: () => SandboxError.make({ message: "Sandbox reset failed" }),
          }).pipe(Effect.ignore),
  );

  return CommandSandbox.of({
    enabled: true,
    prepareCommand: (command) =>
      Effect.tryPromise({
        try: () => manager.wrapWithSandbox(command),
        catch: (error) =>
          SandboxError.make({
            message: `OS sandbox failed to wrap command (fail-closed): ${formatUnknownError(error)}`,
          }),
      }),
  });
});

/**
 * Optional OS-level command sandboxing via `@anthropic-ai/sandbox-runtime`
 * (failing closed when enabled and sandbox dependencies are unavailable).
 *
 * @stability unstable
 */
export class CommandSandbox extends Context.Service<CommandSandbox, CommandSandboxService>()(
  "agent-harness-mcp/workspace/sandbox/CommandSandbox",
) {
  /** @stability unstable */
  static readonly layer = (
    enabled: boolean,
    loadRuntime?: SandboxRuntimeLoader,
  ): Layer.Layer<CommandSandbox, SandboxError, WorkspaceGuard> =>
    Layer.effect(CommandSandbox, makeCommandSandboxService({ enabled, loadRuntime }));
}
