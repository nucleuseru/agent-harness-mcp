import { fileURLToPath, pathToFileURL } from "node:url";

import { Array as Arr, Option, type Path, Schema, String as Str } from "effect";

export class LspError extends Schema.TaggedError<LspError>()("LspError", {
  message: Schema.String,
}) {}

export const LspPositionSchema = Schema.Struct({
  line: Schema.Number,
  character: Schema.Number,
});
export type LspPosition = typeof LspPositionSchema.Type;

export const LspRangeSchema = Schema.Struct({
  start: LspPositionSchema,
  end: LspPositionSchema,
});
export type LspRange = typeof LspRangeSchema.Type;

export const LspLocationSchema = Schema.Struct({
  uri: Schema.String,
  range: LspRangeSchema,
});
export type LspLocation = typeof LspLocationSchema.Type;

export const LspLocationLinkSchema = Schema.Struct({
  targetUri: Schema.String,
  targetRange: LspRangeSchema,
  targetSelectionRange: LspRangeSchema,
});
export type LspLocationLink = typeof LspLocationLinkSchema.Type;

export const LspDiagnosticSchema = Schema.Struct({
  range: LspRangeSchema,
  severity: Schema.optional(Schema.Number),
  code: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  source: Schema.optional(Schema.String),
  message: Schema.String,
});
export type LspDiagnostic = typeof LspDiagnosticSchema.Type;

export const PublishDiagnosticsParamsSchema = Schema.Struct({
  uri: Schema.String,
  diagnostics: Schema.Array(LspDiagnosticSchema),
});

export const DocumentDiagnosticReportSchema = Schema.Struct({
  kind: Schema.String,
  items: LspDiagnosticSchema.pipe(Schema.Array, Schema.optional),
});

export interface LspDocumentSymbol {
  readonly name: string;
  readonly detail?: string | undefined;
  readonly kind: number;
  readonly range: LspRange;
  readonly selectionRange: LspRange;
  readonly children?: ReadonlyArray<LspDocumentSymbol> | undefined;
}

export const LspDocumentSymbolSchema: Schema.Codec<LspDocumentSymbol> = Schema.Struct({
  name: Schema.String,
  detail: Schema.optional(Schema.String),
  kind: Schema.Number,
  range: LspRangeSchema,
  selectionRange: LspRangeSchema,
  children: Schema.suspend((): Schema.Codec<LspDocumentSymbol> => LspDocumentSymbolSchema).pipe(
    Schema.Array,
    Schema.optional,
  ),
});

export const LspSymbolInformationSchema = Schema.Struct({
  name: Schema.String,
  kind: Schema.Number,
  containerName: Schema.optional(Schema.String),
  location: Schema.Struct({
    uri: Schema.String,
    range: Schema.optional(LspRangeSchema),
  }),
});
export type LspSymbolInformation = typeof LspSymbolInformationSchema.Type;

const decodeSingleLocation = Schema.decodeUnknownOption(LspLocationSchema);
const decodeLocationArray = Schema.decodeUnknownOption(Schema.Array(LspLocationSchema));
const decodeLocationLinkArray = Schema.decodeUnknownOption(Schema.Array(LspLocationLinkSchema));

/** @stability unstable */
export const decodePublishDiagnostics = (input: unknown) =>
  Schema.decodeUnknownOption(PublishDiagnosticsParamsSchema)(input);
/** @stability unstable */
export const decodeDiagnosticReport = (input: unknown) =>
  Schema.decodeUnknownOption(DocumentDiagnosticReportSchema)(input);
/** @stability unstable */
export const decodeLocations = (input: unknown): ReadonlyArray<LspLocation> => {
  const arr = decodeLocationArray(input);
  if (Option.isSome(arr)) {
    return arr.value;
  }
  const single = decodeSingleLocation(input);
  if (Option.isSome(single)) {
    return [single.value];
  }
  const links = decodeLocationLinkArray(input);
  if (Option.isSome(links)) {
    return Arr.map(links.value, (link) => ({
      uri: link.targetUri,
      range: link.targetSelectionRange,
    }));
  }
  return [];
};
/** @stability unstable */
export const decodeDocumentSymbols = (input: unknown) =>
  Schema.decodeUnknownOption(
    Schema.Union([Schema.Array(LspDocumentSymbolSchema), Schema.Array(LspSymbolInformationSchema)]),
  )(input);
/** @stability unstable */
export const decodeWorkspaceSymbols = (input: unknown) =>
  Schema.decodeUnknownOption(Schema.Array(LspSymbolInformationSchema))(input);

const SYMBOL_KINDS: Readonly<Record<number, string>> = {
  1: "file",
  2: "module",
  3: "namespace",
  4: "package",
  5: "class",
  6: "method",
  7: "property",
  8: "field",
  9: "constructor",
  10: "enum",
  11: "interface",
  12: "function",
  13: "var",
  14: "const",
  15: "string",
  16: "number",
  17: "boolean",
  18: "array",
  19: "object",
  20: "key",
  21: "null",
  22: "enumMember",
  23: "struct",
  24: "event",
  25: "operator",
  26: "typeParam",
};

export const formatSymbolKind = (kind: number): string => SYMBOL_KINDS[kind] ?? "symbol";

const LANGUAGE_IDS: Readonly<Record<string, string>> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "typescriptreact",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascriptreact",
};

export const languageIdForExtension = (ext: string): string =>
  LANGUAGE_IDS[Str.toLowerCase(ext)] ?? "plaintext";

export const toFileUri = (absPath: string): string => pathToFileURL(absPath).href;

/** @stability unstable */
export const uriToRelativePath = (params: {
  readonly uri: string;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
}): Option.Option<string> => {
  if (!Str.startsWith("file://")(params.uri)) {
    return Option.none();
  }
  try {
    const filePath = fileURLToPath(params.uri);
    const rel = params.pathService.relative(params.rootRealPath, filePath);
    if (
      rel.length === 0 ||
      rel === ".." ||
      Str.startsWith("../")(rel) ||
      Str.startsWith("..\\")(rel)
    ) {
      return Option.none();
    }
    if (params.pathService.isAbsolute(rel)) {
      return Option.none();
    }
    return Option.some(Str.replaceAll("\\", "/")(rel));
  } catch {
    return Option.none();
  }
};

const severityLabel = (severity: number | undefined): string => {
  if (severity === 1) {
    return "error";
  }
  if (severity === 2) {
    return "warning";
  }
  if (severity === 3) {
    return "info";
  }
  return "hint";
};

export const isErrorOrWarning = (diag: LspDiagnostic): boolean =>
  diag.severity === undefined || diag.severity <= 2;

const diagKey = (diag: LspDiagnostic): string =>
  `${diag.severity ?? 1}|${diag.source ?? ""}|${diag.code ?? ""}|${diag.message}`;

export const diffDiagnostics = (params: {
  readonly baseline: ReadonlyArray<LspDiagnostic>;
  readonly current: ReadonlyArray<LspDiagnostic>;
}): ReadonlyArray<LspDiagnostic> => {
  const counts = new Map<string, number>();
  for (const diag of params.baseline) {
    const key = diagKey(diag);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const introduced: Array<LspDiagnostic> = [];
  for (const diag of params.current) {
    if (!isErrorOrWarning(diag)) {
      continue;
    }
    const key = diagKey(diag);
    const prev = counts.get(key) ?? 0;
    if (prev > 0) {
      counts.set(key, prev - 1);
    } else {
      introduced.push(diag);
    }
  }
  return introduced;
};

/** @stability unstable */
export const formatDiagnosticLine = (params: {
  readonly relPath: string;
  readonly diag: LspDiagnostic;
}): string => {
  const { relPath, diag } = params;
  const line = diag.range.start.line + 1;
  const col = diag.range.start.character + 1;
  const sev = severityLabel(diag.severity);
  const src = diag.source ?? "lsp";
  const code = diag.code === undefined ? "" : `(${diag.code})`;
  const cleanMsg = Str.replaceAll(/\s+/gu, " ")(Str.trim(diag.message));
  return `${relPath}:${line}:${col} ${sev} [${src}${code}]: ${cleanMsg}`;
};

/** @stability unstable */
export const formatDiagnosticsSection = (params: {
  readonly relPath: string;
  readonly diagnostics: ReadonlyArray<LspDiagnostic>;
}): string =>
  Arr.join(
    Arr.map(params.diagnostics, (diag) => formatDiagnosticLine({ relPath: params.relPath, diag })),
    "\n",
  );
