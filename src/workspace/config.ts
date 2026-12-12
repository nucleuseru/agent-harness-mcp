import { Context, Effect, FileSystem, Layer, Option, Path, Schema, String as Str } from "effect";

import { isNotFoundError, resolveContainedPath } from "../fs/ops";
import { VerifyCommandSchema } from "./verify-runner";

export const DEFAULT_CHECKPOINT_MAX_FILES = 5_000;
export const DEFAULT_CHECKPOINT_MAX_BYTES = 500 * 1024 * 1024;
export const DEFAULT_TASK_ANCHOR_CADENCE = 8;
export const DEFAULT_LSP_POST_EDIT_TIMEOUT_MS = 800;

const OptionalStringArray = Schema.String.pipe(Schema.Array, Schema.optional);

const VerifyConfigSchema = Schema.Struct({
  checks: VerifyCommandSchema.pipe(Schema.Array, Schema.optional),
  timeoutSeconds: Schema.optional(Schema.Number),
});

const BashConfigSchema = Schema.Struct({
  deniedPatterns: OptionalStringArray,
  defaultTimeoutSeconds: Schema.optional(Schema.Number),
  envAllowlist: OptionalStringArray,
});

const SandboxConfigSchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  allowedDomains: OptionalStringArray,
  denyRead: OptionalStringArray,
});

const BrowserConfigSchema = Schema.Struct({
  allowedHosts: OptionalStringArray,
});

const TaskAnchorConfigSchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  cadence: Schema.optional(Schema.Number),
});

const CheckpointsConfigSchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  maxFiles: Schema.optional(Schema.Number),
  maxBytes: Schema.optional(Schema.Number),
});

const LspServerConfigSchema = Schema.Struct({
  command: Schema.String,
  args: OptionalStringArray,
  extensions: OptionalStringArray,
});

export type LspServerConfig = typeof LspServerConfigSchema.Type;

const LspConfigSchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  oxlint: Schema.optional(Schema.Boolean),
  postEditTimeoutMs: Schema.optional(Schema.Number),
  servers: Schema.optional(Schema.Record(Schema.String, LspServerConfigSchema)),
});

const ContextConfigSchema = Schema.Struct({
  extraFiles: OptionalStringArray,
});

/** @stability unstable */
export const HarnessConfigSchema = Schema.Struct({
  verify: Schema.optional(VerifyConfigSchema),
  bash: Schema.optional(BashConfigSchema),
  sandbox: Schema.optional(SandboxConfigSchema),
  browser: Schema.optional(BrowserConfigSchema),
  protectedPaths: OptionalStringArray,
  taskAnchor: Schema.optional(TaskAnchorConfigSchema),
  checkpoints: Schema.optional(CheckpointsConfigSchema),
  lsp: Schema.optional(LspConfigSchema),
  context: Schema.optional(ContextConfigSchema),
});

/** @stability unstable */
export type HarnessConfig = typeof HarnessConfigSchema.Type;

/** @stability unstable */
export interface ResolvedHarnessConfig {
  readonly raw: HarnessConfig;
  readonly verifyChecks: ReadonlyArray<typeof VerifyCommandSchema.Type>;
  readonly verifyTimeoutSeconds: number | undefined;
  readonly bashDeniedPatterns: ReadonlyArray<string>;
  readonly bashDefaultTimeoutSeconds: number | undefined;
  readonly bashEnvAllowlist: ReadonlyArray<string>;
  readonly sandboxEnabled: boolean;
  readonly sandboxAllowedDomains: ReadonlyArray<string>;
  readonly sandboxDenyRead: ReadonlyArray<string>;
  readonly browserAllowedHosts: ReadonlyArray<string>;
  readonly browserAllowExternal: boolean;
  readonly protectedPaths: ReadonlyArray<string>;
  readonly taskAnchorEnabled: boolean;
  readonly taskAnchorCadence: number;
  readonly checkpointsEnabled: boolean;
  readonly checkpointsMaxFiles: number;
  readonly checkpointsMaxBytes: number;
  readonly lspEnabled: boolean;
  readonly lspOxlint: boolean;
  readonly lspPostEditTimeoutMs: number;
  readonly lspServers: Readonly<Record<string, LspServerConfig>>;
  readonly contextExtraFiles: ReadonlyArray<string>;
}

export interface WorkspaceConfigOverrides {
  readonly sandboxEnabled?: boolean | undefined;
  readonly allowExternalBrowser?: boolean | undefined;
}

/** @stability unstable */
export const HarnessConfigFromString = Schema.fromJsonString(HarnessConfigSchema);

const clampPositiveInt = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;

/** @stability unstable */
export const resolveHarnessConfig = (params: {
  readonly raw: HarnessConfig;
  readonly overrides?: WorkspaceConfigOverrides | undefined;
}): ResolvedHarnessConfig => {
  const { raw, overrides } = params;
  return {
    raw,
    verifyChecks: raw.verify?.checks ?? [],
    verifyTimeoutSeconds: raw.verify?.timeoutSeconds,
    bashDeniedPatterns: raw.bash?.deniedPatterns ?? [],
    bashDefaultTimeoutSeconds: raw.bash?.defaultTimeoutSeconds,
    bashEnvAllowlist: raw.bash?.envAllowlist ?? [],
    sandboxEnabled: overrides?.sandboxEnabled === true || raw.sandbox?.enabled === true,
    sandboxAllowedDomains: raw.sandbox?.allowedDomains ?? [],
    sandboxDenyRead: raw.sandbox?.denyRead ?? [],
    browserAllowedHosts: raw.browser?.allowedHosts ?? ["localhost", "127.0.0.1", "::1"],
    browserAllowExternal: overrides?.allowExternalBrowser === true,
    protectedPaths: raw.protectedPaths ?? [],
    taskAnchorEnabled: raw.taskAnchor?.enabled ?? true,
    taskAnchorCadence: clampPositiveInt(raw.taskAnchor?.cadence, DEFAULT_TASK_ANCHOR_CADENCE),
    checkpointsEnabled: raw.checkpoints?.enabled ?? true,
    checkpointsMaxFiles: clampPositiveInt(raw.checkpoints?.maxFiles, DEFAULT_CHECKPOINT_MAX_FILES),
    checkpointsMaxBytes: clampPositiveInt(raw.checkpoints?.maxBytes, DEFAULT_CHECKPOINT_MAX_BYTES),
    lspEnabled: raw.lsp?.enabled ?? true,
    lspOxlint: raw.lsp?.oxlint ?? true,
    lspPostEditTimeoutMs: clampPositiveInt(
      raw.lsp?.postEditTimeoutMs,
      DEFAULT_LSP_POST_EDIT_TIMEOUT_MS,
    ),
    lspServers: raw.lsp?.servers ?? {},
    contextExtraFiles: raw.context?.extraFiles ?? [],
  };
};

/** @stability unstable */
export const DEFAULT_RESOLVED_CONFIG: ResolvedHarnessConfig = resolveHarnessConfig({ raw: {} });

/** @stability unstable */
export const loadHarnessConfig = Effect.fn("WorkspaceConfig.load")(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly cwd: string;
  readonly overrides?: WorkspaceConfigOverrides | undefined;
}): Effect.fn.Return<ResolvedHarnessConfig> {
  const { fs, pathService, cwd, overrides } = params;
  const parsed = yield* fs.realPath(pathService.resolve(cwd)).pipe(
    Effect.flatMap((rootRealPath) =>
      resolveContainedPath({ fs, pathService, rootRealPath, targetPath: ".harness/config.json" }),
    ),
    Effect.flatMap((safePath) => fs.readFileString(safePath, "utf8")),
    Effect.flatMap(Schema.decodeUnknownEffect(HarnessConfigFromString)),
    Effect.asSome,
    Effect.catch((error) => {
      if (isNotFoundError(error) || Str.includes("NotFound")(String(error))) {
        return Effect.succeedNone;
      }
      return Effect.logWarning(
        `Ignoring invalid or unreadable .harness/config.json: ${String(error)}`,
      ).pipe(Effect.as(Option.none<HarnessConfig>()));
    }),
  );
  return resolveHarnessConfig({ raw: Option.getOrElse(parsed, () => ({})), overrides });
});

/**
 * Provides the resolved `.harness/config.json` policy merged with CLI overrides.
 *
 * @stability unstable
 */
export class WorkspaceConfig extends Context.Service<WorkspaceConfig, ResolvedHarnessConfig>()(
  "web-agent-harness/workspace/config/WorkspaceConfig",
) {
  /** @stability unstable */
  static readonly layer = (
    cwd: string,
    overrides?: WorkspaceConfigOverrides,
  ): Layer.Layer<WorkspaceConfig, never, FileSystem.FileSystem | Path.Path> =>
    Layer.effect(
      WorkspaceConfig,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        return yield* loadHarnessConfig({ fs, pathService, cwd, overrides });
      }),
    );

  /** @stability unstable */
  static readonly defaultLayer: Layer.Layer<WorkspaceConfig> = Layer.succeed(
    WorkspaceConfig,
    DEFAULT_RESOLVED_CONFIG,
  );
}
