import { Context, Effect, Layer } from "effect";

import { formatUnknownError } from "../shared/errors";
import { WorkspaceConfig } from "./config";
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

const compileDeniedPatterns = (
  patterns: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<{ readonly raw: string; readonly regex: RegExp }>, SandboxError> =>
  Effect.forEach(
    patterns,
    (raw) =>
      Effect.try({
        try: () => ({ raw, regex: new RegExp(raw, "iu") }),
        catch: (error) =>
          SandboxError.make({
            message: `Invalid bash.deniedPatterns regex '/${raw}/': ${formatUnknownError(error)}`,
          }),
      }),
    { concurrency: 1 },
  );

const assertNotDenied = (
  command: string,
  denied: ReadonlyArray<{ readonly raw: string; readonly regex: RegExp }>,
): Effect.Effect<void, SandboxError> => {
  for (const pattern of denied) {
    if (pattern.regex.test(command)) {
      return Effect.fail(
        SandboxError.make({
          message: `Command blocked by bash.deniedPatterns rule /${pattern.raw}/`,
        }),
      );
    }
  }
  return Effect.void;
};

const makeCommandSandboxService = Effect.fn("CommandSandbox.make")(function* (
  loadRuntime?: SandboxRuntimeLoader,
) {
  const config = yield* WorkspaceConfig;
  const guard = yield* WorkspaceGuard;
  const denied = yield* compileDeniedPatterns(config.bashDeniedPatterns);

  if (!config.sandboxEnabled) {
    return CommandSandbox.of({
      enabled: false,
      prepareCommand: (command) => assertNotDenied(command, denied).pipe(Effect.as(command)),
    });
  }

  const manager = yield* Effect.acquireRelease(
    initializeSandboxManager({ rootRealPath: guard.rootRealPath, config, loadRuntime }),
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
      assertNotDenied(command, denied).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: () => manager.wrapWithSandbox(command),
            catch: (error) =>
              SandboxError.make({
                message: `OS sandbox failed to wrap command (fail-closed): ${formatUnknownError(error)}`,
              }),
          }),
        ),
      ),
  });
});

/**
 * Enforces `bash.deniedPatterns` guardrails and optional OS-level command sandboxing via
 * `@anthropic-ai/sandbox-runtime` (failing closed when sandbox dependencies are unavailable).
 *
 * @stability unstable
 */
export class CommandSandbox extends Context.Service<CommandSandbox, CommandSandboxService>()(
  "web-agent-harness/workspace/sandbox/CommandSandbox",
) {
  /** @stability unstable */
  static readonly makeLayer = (
    loadRuntime?: SandboxRuntimeLoader,
  ): Layer.Layer<CommandSandbox, SandboxError, WorkspaceConfig | WorkspaceGuard> =>
    Layer.effect(CommandSandbox, makeCommandSandboxService(loadRuntime));

  /** @stability unstable */
  static readonly layer: Layer.Layer<
    CommandSandbox,
    SandboxError,
    WorkspaceConfig | WorkspaceGuard
  > = CommandSandbox.makeLayer();
}
