import {
  Array as Arr,
  Effect,
  type FileSystem,
  Number as Num,
  Option,
  Order,
  type Path,
  Record as Rec,
  String as Str,
} from "effect";

import {
  DEFAULT_RESOLVED_CONFIG,
  type LspServerConfig,
  WorkspaceConfig,
} from "../workspace/config";
import type { WorkspaceGuard } from "../workspace/confinement";
import type { LspManagerService } from "./manager";
import { LspError } from "./protocol";

const DEFAULT_REPO_MAP_LIMIT = 40;
const MAX_REPO_MAP_LIMIT = 100;
const MAX_SYMBOLS_PER_FILE = 12;

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".harness",
  ".next",
  ".turbo",
]);

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

const collectTargetExtensions = (
  servers: Readonly<Record<string, LspServerConfig>>,
): ReadonlySet<string> => {
  const extensions = new Set(SOURCE_EXTENSIONS);
  for (const cfg of Rec.values(servers)) {
    for (const ext of cfg.extensions ?? []) {
      const normalized = Str.toLowerCase(Str.trim(ext));
      if (normalized.length > 0) {
        extensions.add(Str.startsWith(".")(normalized) ? normalized : `.${normalized}`);
      }
    }
  }
  return extensions;
};

const EXPORT_DECL_RE =
  /^export\s+(?:declare\s+)?(?:abstract\s+)?(class|interface|type|enum|function|const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)/u;

const extractFallbackSymbols = (content: string): ReadonlyArray<string> => {
  const symbols: Array<string> = [];
  const lines = Str.split("\n")(content);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined) {
      continue;
    }
    const match = EXPORT_DECL_RE.exec(Str.trim(line));
    if (match?.[1] !== undefined && match[2] !== undefined) {
      symbols.push(`${match[1]} ${match[2]} (L${index + 1})`);
    }
  }
  return symbols;
};

const collectSourceFiles = Effect.fnUntraced(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootDir: string;
  readonly baseDir: string;
  readonly limit: number;
  readonly extensions: ReadonlySet<string>;
}) {
  const { fs, pathService, rootDir, baseDir, limit, extensions } = params;
  const statOpt = yield* fs.stat(baseDir).pipe(Effect.option);
  if (Option.isSome(statOpt) && statOpt.value.type === "File") {
    return [baseDir] as ReadonlyArray<string>;
  }

  const queue: Array<string> = [baseDir];
  const collected: Array<string> = [];
  while (queue.length > 0 && collected.length < limit * 3) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    const entries = yield* fs
      .readDirectoryEntries(current)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<FileSystem.DirectoryEntry> => []));
    const sorted = Arr.sort(
      entries,
      Order.mapInput(Order.String, (entry: FileSystem.DirectoryEntry) => entry.name),
    );
    for (const entry of sorted) {
      if (entry.type === "Directory") {
        if (!IGNORED_DIRS.has(entry.name) && !Str.startsWith(".")(entry.name)) {
          queue.push(pathService.join(current, entry.name));
        }
        continue;
      }
      if (entry.type !== "File") {
        continue;
      }
      const ext = Str.toLowerCase(pathService.extname(entry.name));
      if (extensions.has(ext)) {
        collected.push(pathService.join(current, entry.name));
      }
    }
  }
  const byRel = Order.mapInput(Order.String, (full: string) => pathService.relative(rootDir, full));
  return Arr.take(Arr.sort(collected, byRel), limit);
});

const summarizeFileSymbols = Effect.fnUntraced(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly lsp: LspManagerService;
  readonly safePath: string;
}): Effect.fn.Return<ReadonlyArray<string>> {
  const lspOutline = yield* params.lsp.tryOutlineLines(params.safePath);
  if (Option.isSome(lspOutline)) {
    const topLevel = Arr.filter(lspOutline.value, (line) => !Str.startsWith("  ")(line));
    return Arr.take(topLevel, MAX_SYMBOLS_PER_FILE);
  }
  const content = yield* params.fs
    .readFileString(params.safePath, "utf8")
    .pipe(Effect.orElseSucceed(() => ""));
  return Arr.take(extractFallbackSymbols(content), MAX_SYMBOLS_PER_FILE);
});

const formatRepoMapSection = (
  pathService: Path.Path,
  rootRealPath: string,
  fullPath: string,
  symbols: ReadonlyArray<string>,
): string => {
  const rel = Str.replaceAll("\\", "/")(pathService.relative(rootRealPath, fullPath));
  return symbols.length === 0
    ? rel
    : `${rel}\n${Arr.join(
        Arr.map(symbols, (s) => `  ${s}`),
        "\n",
      )}`;
};

const resolveRepoMapBase = Effect.fnUntraced(function* (
  guard: WorkspaceGuard["Service"],
  targetPath: string | undefined,
): Effect.fn.Return<string, LspError> {
  if (targetPath === undefined || Str.trim(targetPath).length === 0) {
    return guard.rootRealPath;
  }
  return yield* guard
    .resolveContainedPath(targetPath)
    .pipe(Effect.mapError((error) => LspError.make({ message: error.message })));
});

/**
 * Builds a concise structural repository map listing source files and their top-level symbols.
 *
 * @stability unstable
 */
export const buildRepoMap = Effect.fn("LspRepoMap.build")(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly guard: WorkspaceGuard["Service"];
  readonly lsp: LspManagerService;
  readonly targetPath?: string | undefined;
  readonly limit?: number | undefined;
}): Effect.fn.Return<string, LspError> {
  const { fs, pathService, guard, lsp, targetPath, limit } = params;
  const maybeConfig = yield* Effect.serviceOption(WorkspaceConfig);
  const config = Option.getOrElse(maybeConfig, () => DEFAULT_RESOLVED_CONFIG);
  const baseDir = yield* resolveRepoMapBase(guard, targetPath);
  const safeLimit =
    limit !== undefined && Number.isFinite(limit)
      ? Num.clamp(Math.floor(limit), { minimum: 1, maximum: MAX_REPO_MAP_LIMIT })
      : DEFAULT_REPO_MAP_LIMIT;
  const files = yield* collectSourceFiles({
    fs,
    pathService,
    rootDir: guard.rootRealPath,
    baseDir,
    limit: safeLimit,
    extensions: collectTargetExtensions(config.lspServers),
  });
  if (files.length === 0) {
    return "(no source files found)";
  }
  const sections = yield* Effect.forEach(
    files,
    (fullPath) =>
      summarizeFileSymbols({ fs, lsp, safePath: fullPath }).pipe(
        Effect.map((symbols) =>
          formatRepoMapSection(pathService, guard.rootRealPath, fullPath, symbols),
        ),
      ),
    { concurrency: 4 },
  );
  return Arr.join(sections, "\n");
});
