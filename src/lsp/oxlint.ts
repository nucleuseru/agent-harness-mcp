import {
  Array as Arr,
  Duration,
  Effect,
  type FileSystem,
  Option,
  type Path,
  Schema,
  Stream,
  String as Str,
} from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import { scrubbedHostEnv } from "../workspace/env-scrub";
import type { LspDiagnostic } from "./protocol";

const OXLINT_TIMEOUT = Duration.seconds(2);
const OXLINT_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

const OxlintOutputSchema = Schema.Struct({
  diagnostics: Schema.Array(
    Schema.Struct({
      message: Schema.String,
      code: Schema.optional(Schema.String),
      severity: Schema.optional(Schema.String),
      labels: Schema.Struct({
        span: Schema.Struct({
          line: Schema.Number,
          column: Schema.Number,
          length: Schema.optional(Schema.Number),
        }),
      }).pipe(Schema.Array, Schema.optional),
    }),
  ),
});

const OxlintOutputFromString = Schema.fromJsonString(OxlintOutputSchema);

const toLspDiagnostic = (
  entry: (typeof OxlintOutputSchema.Type)["diagnostics"][number],
): LspDiagnostic => {
  const span = entry.labels?.[0]?.span;
  const startLine = Math.max(0, (span?.line ?? 1) - 1);
  const startChar = Math.max(0, (span?.column ?? 1) - 1);
  const length = Math.max(1, span?.length ?? 1);
  return {
    range: {
      start: { line: startLine, character: startChar },
      end: { line: startLine, character: startChar + length },
    },
    severity: entry.severity === "warning" ? 2 : 1,
    code: entry.code,
    source: "oxlint",
    message: entry.message,
  };
};

/**
 * Runs single-file `oxlint --format json` when the workspace provides `node_modules/.bin/oxlint`.
 * Returns an empty array cleanly if `oxlint` is unavailable, unsupported for the file, or times out.
 *
 * @stability unstable
 */
export const runSingleFileOxlint = Effect.fn("LspOxlint.checkFile")(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly rootRealPath: string;
  readonly safePath: string;
  readonly envAllowlist: ReadonlyArray<string>;
}): Effect.fn.Return<ReadonlyArray<LspDiagnostic>> {
  const { fs, pathService, spawner, rootRealPath, safePath, envAllowlist } = params;
  const ext = Str.toLowerCase(pathService.extname(safePath));
  if (!OXLINT_EXTENSIONS.has(ext)) {
    return [];
  }
  const localBin = pathService.join(rootRealPath, "node_modules", ".bin", "oxlint");
  const hasBin = yield* fs.exists(localBin).pipe(Effect.orElseSucceed(() => false));
  if (!hasBin) {
    return [];
  }

  const run = Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(localBin, ["--format", "json", safePath], {
          cwd: rootRealPath,
          env: { ...scrubbedHostEnv(envAllowlist), NO_COLOR: "1" },
          extendEnv: false,
        }),
      );
      const chunks = yield* handle.stdout.pipe(Stream.decodeText(), Stream.runCollect);
      yield* handle.exitCode;
      return Arr.join(chunks, "");
    }),
  );

  const rawOption = yield* run.pipe(
    Effect.timeoutOption(OXLINT_TIMEOUT),
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  if (Option.isNone(rawOption) || Str.trim(rawOption.value).length === 0) {
    return [];
  }
  const parsed = yield* Schema.decodeEffect(OxlintOutputFromString)(rawOption.value).pipe(
    Effect.option,
  );
  return Option.isSome(parsed) ? Arr.map(parsed.value.diagnostics, toLspDiagnostic) : [];
});
