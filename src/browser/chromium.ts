import {
  Array as Arr,
  Effect,
  type FileSystem,
  Option,
  Order,
  type Path,
  Predicate,
  Result,
  String as Str,
} from "effect";
import type * as Playwright from "playwright-core";

import { formatUnknownError } from "../shared/errors";
import { BrowserError } from "./errors";

export type PlaywrightModule = typeof Playwright;

const ENV_BINARY_KEYS = [
  "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH",
  "CHROME_EXECUTABLE_PATH",
  "CHROME_PATH",
  "CHROMIUM_PATH",
] as const;

const SYSTEM_BROWSER_PATHS = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/local/bin/chromium",
  "/opt/google/chrome/chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
] as const;

const BINARY_NAMES = [
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
] as const;

const isPlaywrightModule = (mod: unknown): mod is PlaywrightModule =>
  Predicate.isObject(mod) &&
  Predicate.isObject(mod["chromium"]) &&
  Predicate.isFunction(mod["chromium"]["launch"]);

/** Dynamically loads `playwright-core` on first browser use so startup stays instant. */
export const loadPlaywrightCore: Effect.Effect<PlaywrightModule, BrowserError> = Effect.tryPromise({
  try: () => import("playwright-core") as Promise<unknown>,
  catch: (error) =>
    BrowserError.make({
      message: `Playwright runtime ('playwright-core') is unavailable: ${formatUnknownError(error)}. Install it with 'pnpm add -O playwright-core'.`,
    }),
}).pipe(
  Effect.filterOrFail(isPlaywrightModule, () =>
    BrowserError.make({
      message: "'playwright-core' module loaded without chromium.launch export",
    }),
  ),
);

const isExecutableFile = (fs: FileSystem.FileSystem, candidate: string): Effect.Effect<boolean> =>
  fs.stat(candidate).pipe(
    Effect.map((stat) => stat.type === "File"),
    Effect.orElseSucceed(() => false),
  );

const reverseStringOrder = Order.flip(Order.String);

const listDescendingEntries = (
  fs: FileSystem.FileSystem,
  dir: string,
): Effect.Effect<ReadonlyArray<string>> =>
  fs.readDirectory(dir).pipe(
    Effect.map((names) => Arr.sort(names, reverseStringOrder)),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );

const collectPuppeteerCandidates = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  homeDir: string,
) {
  const base = pathService.join(homeDir, ".cache", "puppeteer");
  const candidates: Array<string> = [];
  const specs = [
    ["chrome-headless-shell", "chrome-headless-shell-linux64", "chrome-headless-shell"],
    ["chrome", "chrome-linux64", "chrome"],
  ] as const;
  for (const [bucket, innerDir, bin] of specs) {
    const bucketDir = pathService.join(base, bucket);
    const versions = yield* listDescendingEntries(fs, bucketDir);
    for (const ver of versions) {
      candidates.push(pathService.join(bucketDir, ver, innerDir, bin));
    }
  }
  return candidates;
});

const collectPlaywrightCacheCandidates = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  homeDir: string,
) {
  const base = pathService.join(homeDir, ".cache", "ms-playwright");
  const entries = yield* listDescendingEntries(fs, base);
  const candidates: Array<string> = [];
  for (const entry of entries) {
    if (Str.startsWith("chromium_headless_shell-")(entry)) {
      candidates.push(
        pathService.join(base, entry, "chrome-headless-shell-linux64", "chrome-headless-shell"),
        pathService.join(base, entry, "chrome-linux", "headless_shell"),
      );
    } else if (Str.startsWith("chromium-")(entry)) {
      candidates.push(
        pathService.join(base, entry, "chrome-linux64", "chrome"),
        pathService.join(base, entry, "chrome-linux", "chrome"),
      );
    }
  }
  return candidates;
});

const collectPathCandidates = (pathService: Path.Path, pathEnv: string | undefined) => {
  if (pathEnv === undefined || Str.trim(pathEnv).length === 0) {
    return [];
  }
  const delimiter = process.platform === "win32" ? ";" : ":";
  const dirs = Arr.filter(Str.split(delimiter)(pathEnv), (dir) => Str.trim(dir).length > 0);
  const out: Array<string> = [];
  for (const dir of dirs) {
    for (const bin of BINARY_NAMES) {
      out.push(pathService.join(dir, bin));
    }
  }
  return out;
};

const collectChromiumCandidates = Effect.fnUntraced(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly playwright: PlaywrightModule;
  readonly env: Readonly<Record<string, string | undefined>>;
}) {
  const envPaths = Arr.filterMap(ENV_BINARY_KEYS, (key) => {
    const val = params.env[key];
    return val !== undefined && Str.trim(val).length > 0
      ? Result.succeed(Str.trim(val))
      : Result.failVoid;
  });
  const defaultExec = yield* Effect.try({
    try: () => params.playwright.chromium.executablePath(),
    catch: () => "",
  }).pipe(Effect.orElseSucceed(() => ""));
  const homeDir = params.env["HOME"] ?? params.env["USERPROFILE"];
  const cachePaths =
    homeDir !== undefined && Str.trim(homeDir).length > 0
      ? [
          ...(yield* collectPlaywrightCacheCandidates(params.fs, params.pathService, homeDir)),
          ...(yield* collectPuppeteerCandidates(params.fs, params.pathService, homeDir)),
        ]
      : [];
  return Arr.dedupe([
    ...envPaths,
    ...(defaultExec.length > 0 ? [defaultExec] : []),
    ...cachePaths,
    ...SYSTEM_BROWSER_PATHS,
    ...collectPathCandidates(params.pathService, params.env["PATH"]),
  ]);
});

/**
 * Locates an executable Chromium/Chrome binary across Playwright, Puppeteer, and system paths.
 *
 * @stability unstable
 */
export const resolveChromiumExecutablePath = Effect.fn("Browser.resolveChromium")(
  function* (params: {
    readonly fs: FileSystem.FileSystem;
    readonly pathService: Path.Path;
    readonly playwright: PlaywrightModule;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  }): Effect.fn.Return<string, BrowserError> {
    const candidates = yield* collectChromiumCandidates({
      fs: params.fs,
      pathService: params.pathService,
      playwright: params.playwright,
      env: params.env ?? process.env,
    });
    const firstFound = yield* Effect.findFirst(candidates, (candidate) =>
      isExecutableFile(params.fs, candidate),
    );
    return yield* Option.match(firstFound, {
      onNone: () =>
        BrowserError.make({
          message:
            "No Chromium/Chrome executable found. Install Chromium ('pnpm exec playwright-core install chromium') or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH.",
        }),
      onSome: Effect.succeed,
    });
  },
);
