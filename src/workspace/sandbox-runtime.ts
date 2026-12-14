import { Effect, Predicate, Schema } from "effect";

import { formatUnknownError } from "../shared/errors";

const DEFAULT_DENY_READ: ReadonlyArray<string> = ["~/.ssh", "~/.aws", "~/.gnupg", "~/.config/gh"];
const DEFAULT_DENY_WRITE: ReadonlyArray<string> = [
  ".git/hooks",
  ".git/config",
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
];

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

const buildSandboxRuntimeConfig = (rootRealPath: string): Record<string, unknown> => ({
  network: {
    allowedDomains: [],
    deniedDomains: [],
  },
  filesystem: {
    denyRead: [...DEFAULT_DENY_READ],
    allowWrite: [rootRealPath, "/tmp"],
    denyWrite: [...DEFAULT_DENY_WRITE],
  },
  allowUnsandboxedCommands: false,
  failIfUnavailable: true,
});

/** @stability unstable */
export type SandboxRuntimeLoader = () => Effect.Effect<SandboxRuntimeModule, SandboxError>;

/** @stability unstable */
export const initializeSandboxManager = Effect.fn("CommandSandbox.initialize")(function* (params: {
  readonly rootRealPath: string;
  readonly loadRuntime?: SandboxRuntimeLoader | undefined;
}): Effect.fn.Return<SandboxRuntimeModule["SandboxManager"], SandboxError> {
  const runtime = yield* (params.loadRuntime ?? loadSandboxRuntime)();
  const manager = runtime.SandboxManager;
  const runtimeConfig = buildSandboxRuntimeConfig(params.rootRealPath);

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
