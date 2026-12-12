import {
  Array as Arr,
  Effect,
  type FileSystem,
  Number as Num,
  Option,
  Order,
  type Path,
  String as Str,
} from "effect";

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
}) {
  const { fs, pathService, rootDir, baseDir, limit } = params;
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
      if (SOURCE_EXTENSIONS.has(ext)) {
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
  const baseDir =
    targetPath !== undefined && Str.trim(targetPath).length > 0
      ? yield* guard
          .resolveContainedPath(targetPath)
          .pipe(Effect.mapError((error) => LspError.make({ message: error.message })))
      : guard.rootRealPath;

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
  });

  if (files.length === 0) {
    return "(no source files found)";
  }

  const sections: Array<string> = [];
  for (const fullPath of files) {
    const rel = Str.replaceAll("\\", "/")(pathService.relative(guard.rootRealPath, fullPath));
    const symbols = yield* summarizeFileSymbols({ fs, lsp, safePath: fullPath });
    if (symbols.length === 0) {
      sections.push(rel);
    } else {
      sections.push(
        `${rel}\n${Arr.join(
          Arr.map(symbols, (s) => `  ${s}`),
          "\n",
        )}`,
      );
    }
  }
  return Arr.join(sections, "\n");
});
