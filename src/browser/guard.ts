import { fileURLToPath } from "node:url";

import { Array as Arr, Effect, Option, String as Str } from "effect";
import type * as Playwright from "playwright-core";

import type { ResolvedHarnessConfig } from "../workspace/config";
import type { WorkspaceGuard } from "../workspace/confinement";
import { BrowserError, type BrowserUrlTarget } from "./errors";

export interface BlockedSubresourceEvent {
  readonly url: string;
  readonly reason: string;
  readonly page: Playwright.Page | undefined;
}

export interface BrowserGuardTracker {
  readonly consumeBlockedNavigation: () => Option.Option<string>;
  readonly consumeRedirectedNavigation: () => Option.Option<string>;
  readonly noteBlockedSubresource: (callback: (event: BlockedSubresourceEvent) => void) => void;
}

const DEFAULT_BROWSER_HOST = "127.0.0.1";

const stripBrackets = (host: string): string =>
  Str.startsWith("[")(host) && Str.endsWith("]")(host) ? Str.slice(1, host.length - 1)(host) : host;

const normalizeHostToken = (host: string): string => Str.toLowerCase(stripBrackets(Str.trim(host)));

const isValidHostInput = (host: string): boolean => {
  const trimmed = Str.trim(host);
  return (
    trimmed.length > 0 &&
    !Str.includes("://")(trimmed) &&
    !Str.includes("/")(trimmed) &&
    !Str.includes("?")(trimmed) &&
    !Str.includes("#")(trimmed) &&
    !Str.includes("@")(trimmed) &&
    !/\s/u.test(trimmed)
  );
};

const formatUrlHost = (host: string): string => {
  const clean = stripBrackets(Str.trim(host));
  return Str.includes(":")(clean) ? `[${clean}]` : clean;
};

/** Parses a URL string safely into an `Option<URL>`. */
export const parseBrowserUrlOption = (raw: string): Option.Option<URL> => {
  try {
    return Option.some(new URL(raw));
  } catch {
    return Option.none();
  }
};

/** Builds a target URL from structured `{ port, path, host }` or explicit `url`. */
export const buildBrowserTargetUrl = (
  target: BrowserUrlTarget,
): Effect.Effect<URL, BrowserError> => {
  const { port, path, host, url } = target;
  if (url !== undefined && port !== undefined) {
    return Effect.fail(
      BrowserError.make({
        message: "Specify either 'url' or 'port' (+ optional 'host'/'path'), not both",
      }),
    );
  }

  if (port !== undefined) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return Effect.fail(
        BrowserError.make({ message: `Port must be an integer between 1 and 65535 (got ${port})` }),
      );
    }
    const chosenHost = host ?? DEFAULT_BROWSER_HOST;
    if (!isValidHostInput(chosenHost)) {
      return Effect.fail(BrowserError.make({ message: `Invalid host '${chosenHost}'` }));
    }
    const cleanPath = path === undefined ? "/" : Str.startsWith("/")(path) ? path : `/${path}`;
    return Effect.try({
      try: () => new URL(`http://${formatUrlHost(chosenHost)}:${port}${cleanPath}`),
      catch: () => BrowserError.make({ message: "Invalid browser target parameters" }),
    });
  }

  if (url === undefined || Str.trim(url).length === 0) {
    return Effect.fail(BrowserError.make({ message: "Provide either 'url' or 'port'" }));
  }

  return Effect.try({
    try: () => new URL(Str.trim(url)),
    catch: () => BrowserError.make({ message: `Invalid URL '${url}'` }),
  });
};

const matchesAllowedPattern = (hostname: string, pattern: string): boolean => {
  const target = normalizeHostToken(hostname);
  const cleanPattern = normalizeHostToken(pattern);
  if (cleanPattern.length === 0) {
    return false;
  }
  if (cleanPattern === "*") {
    return true;
  }
  if (Str.startsWith("*.")(cleanPattern)) {
    const suffix = Str.slice(1)(cleanPattern);
    return Str.endsWith(suffix)(target) && target.length > suffix.length;
  }
  if (cleanPattern === "localhost") {
    return target === "localhost" || Str.endsWith(".localhost")(target);
  }
  return target === cleanPattern;
};

export const isHostAllowed = (params: {
  readonly hostname: string;
  readonly allowedHosts: ReadonlyArray<string>;
  readonly allowExternal: boolean;
}): boolean =>
  params.allowExternal ||
  Arr.some(params.allowedHosts, (pattern) => matchesAllowedPattern(params.hostname, pattern));

const checkContainedFileUrl = (params: {
  readonly parsedUrl: URL;
  readonly guard: WorkspaceGuard["Service"];
}): Effect.Effect<void, BrowserError> =>
  Effect.try({
    try: () => fileURLToPath(params.parsedUrl),
    catch: () => BrowserError.make({ message: `Invalid file URL '${params.parsedUrl.href}'` }),
  }).pipe(
    Effect.flatMap((localPath) =>
      params.guard.resolveContainedPath(localPath).pipe(
        Effect.asVoid,
        Effect.mapError((err) => BrowserError.make({ message: err.message })),
      ),
    ),
  );

/**
 * Validates a URL scheme, host policy, and workspace containment for browser access.
 *
 * @stability unstable
 */
export const assertAllowedBrowserUrl = Effect.fnUntraced(function* (params: {
  readonly parsedUrl: URL;
  readonly config: ResolvedHarnessConfig;
  readonly guard: WorkspaceGuard["Service"];
  readonly isSubresource?: boolean | undefined;
}): Effect.fn.Return<void, BrowserError> {
  const { parsedUrl, config, guard, isSubresource = false } = params;
  const protocol = Str.toLowerCase(parsedUrl.protocol);

  if (protocol === "about:" && parsedUrl.href === "about:blank") {
    return;
  }
  if (isSubresource && (protocol === "data:" || protocol === "blob:")) {
    return;
  }
  if (protocol === "file:") {
    return yield* checkContainedFileUrl({ parsedUrl, guard });
  }
  if (protocol !== "http:" && protocol !== "https:") {
    return yield* BrowserError.make({
      message: `Blocked browser request with disallowed scheme '${protocol}' (${parsedUrl.href})`,
    });
  }

  const allowed = isHostAllowed({
    hostname: parsedUrl.hostname,
    allowedHosts: config.browserAllowedHosts,
    allowExternal: config.browserAllowExternal,
  });
  if (!allowed) {
    return yield* BrowserError.make({
      message: `Blocked browser request to disallowed external host '${parsedUrl.hostname}' (${parsedUrl.href}). Allow it in .harness/config.json browser.allowedHosts or --allow-external-browser.`,
    });
  }
});

export const isMainFrameNavigation = (request: Playwright.Request): boolean => {
  if (!request.isNavigationRequest()) {
    return false;
  }
  try {
    return request.frame().parentFrame() === null;
  } catch {
    return true;
  }
};

export const tryRequestPage = (request: Playwright.Request): Playwright.Page | undefined => {
  try {
    return request.frame().page();
  } catch {
    return undefined;
  }
};

/** @stability unstable */
export const checkBrowserUrlString = (params: {
  readonly rawUrl: string;
  readonly config: ResolvedHarnessConfig;
  readonly guard: WorkspaceGuard["Service"];
  readonly isSubresource: boolean;
}): Effect.Effect<Option.Option<string>> => {
  const parsedOption = parseBrowserUrlOption(params.rawUrl);
  if (Option.isNone(parsedOption)) {
    return Effect.succeedSome(`Blocked invalid request URL '${params.rawUrl}'`);
  }
  return assertAllowedBrowserUrl({
    parsedUrl: parsedOption.value,
    config: params.config,
    guard: params.guard,
    isSubresource: params.isSubresource,
  }).pipe(
    Effect.as(Option.none<string>()),
    Effect.catch((err) => Effect.succeedSome(err.message)),
  );
};
