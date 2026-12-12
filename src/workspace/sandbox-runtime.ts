import { Array as Arr, Effect, Predicate, Schema } from "effect";

import { formatUnknownError } from "../shared/errors";
import type { ResolvedHarnessConfig } from "./config";

const DEFAULT_DENY_READ: ReadonlyArray<string> = ["~/.ssh", "~/.aws", "~/.gnupg", "~/.config/gh"];

export class SandboxError extends Schema.TaggedError<SandboxError>()("SandboxError", {
  message: Schema.String,
}) {}

export interface SandboxRuntimeModule {
  readonly SandboxManager: {
    readonly initialize: (
      config: Record<string, unknown>,
      askCallback?: unknown,
      enableLogMonitor?: boolean,
    ) => Promise<void>;
    readonly wrapWithSandbox: (command: string) => Promise<string>;
    readonly getLinuxGlobPatternWarnings?: () => ReadonlyArray<string>;
    readonly reset?: () => Promise<void>;
  };
}

const isSandboxRuntimeModule = (mod: unknown): mod is SandboxRuntimeModule => {
  if (!Predicate.isObject(mod) || !Predicate.isObject(mod["SandboxManager"])) {
    return false;
  }
  const manager = mod["SandboxManager"];
  return (
    Predicate.isFunction(manager["initialize"]) && Predicate.isFunction(manager["wrapWithSandbox"])
  );
};

const loadSandboxRuntime = (): Effect.Effect<SandboxRuntimeModule, SandboxError> => {
  const specifier = "@anthropic-ai/sandbox-runtime";
  return Effect.tryPromise({
    try: () => import(specifier) as Promise<unknown>,
    catch: (error) =>
      SandboxError.make({
        message: `OS sandbox enabled but '@anthropic-ai/sandbox-runtime' is unavailable (fail-closed): ${formatUnknownError(error)}`,
      }),
  }).pipe(
    Effect.filterOrFail(isSandboxRuntimeModule, () =>
      SandboxError.make({
        message:
          "OS sandbox enabled but '@anthropic-ai/sandbox-runtime' does not export SandboxManager",
      }),
    ),
  );
};

const DEFAULT_DENY_WRITE: ReadonlyArray<string> = [
  ".git/hooks",
  ".git/config",
  ".harness/config.json",
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
];

const buildSandboxRuntimeConfig = (
  rootRealPath: string,
  config: ResolvedHarnessConfig,
): Record<string, unknown> => ({
  network: {
    allowedDomains: [...config.sandboxAllowedDomains],
    deniedDomains: [],
  },
  filesystem: {
    denyRead: [...Arr.dedupe([...DEFAULT_DENY_READ, ...config.sandboxDenyRead])],
    allowWrite: [rootRealPath, "/tmp"],
    denyWrite: [...Arr.dedupe([...DEFAULT_DENY_WRITE, ...config.protectedPaths])],
  },
  allowUnsandboxedCommands: false,
  failIfUnavailable: true,
});

/** @stability unstable */
export type SandboxRuntimeLoader = () => Effect.Effect<SandboxRuntimeModule, SandboxError>;

/** @stability unstable */
export const initializeSandboxManager = Effect.fn("CommandSandbox.initialize")(function* (params: {
  readonly rootRealPath: string;
  readonly config: ResolvedHarnessConfig;
  readonly loadRuntime?: SandboxRuntimeLoader | undefined;
}): Effect.fn.Return<SandboxRuntimeModule["SandboxManager"], SandboxError> {
  const runtime = yield* (params.loadRuntime ?? loadSandboxRuntime)();
  const manager = runtime.SandboxManager;
  const runtimeConfig = buildSandboxRuntimeConfig(params.rootRealPath, params.config);

  yield* Effect.tryPromise({
    try: () => manager.initialize(runtimeConfig),
    catch: (error) =>
      SandboxError.make({
        message: `OS sandbox failed to initialize (fail-closed): ${formatUnknownError(error)}`,
      }),
  });

  if (manager.getLinuxGlobPatternWarnings !== undefined) {
    for (const warning of manager.getLinuxGlobPatternWarnings()) {
      yield* Effect.logWarning(`Sandbox glob warning: ${warning}`);
    }
  }

  return manager;
});
