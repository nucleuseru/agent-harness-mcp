import { pathToFileURL } from "node:url";

import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer, Path } from "effect";

import { loadPlaywrightCore, resolveChromiumExecutablePath } from "../../src/browser/chromium";
import { computeAriaDiff, formatTelemetryBlock } from "../../src/browser/format";
import { assertAllowedBrowserUrl, buildBrowserTargetUrl } from "../../src/browser/guard";
import { saveEvidenceBytesAtPath } from "../../src/workspace/artifacts";
import { DEFAULT_RESOLVED_CONFIG, resolveHarnessConfig } from "../../src/workspace/config";
import { WorkspaceGuard } from "../../src/workspace/confinement";

const setupGuardFixture = Effect.fn("BrowserGuardTest.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-browser-unit-" });
  const workspaceDir = pathService.join(base, "workspace");
  const outsideDir = pathService.join(base, "outside");
  yield* fs.makeDirectory(workspaceDir, { recursive: true });
  yield* fs.makeDirectory(outsideDir, { recursive: true });
  yield* fs.writeFileString(pathService.join(workspaceDir, "index.html"), "<h1>Safe</h1>");
  yield* fs.writeFileString(pathService.join(outsideDir, "secret.html"), "<h1>Secret</h1>");
  yield* fs.symlink(
    pathService.join(outsideDir, "secret.html"),
    pathService.join(workspaceDir, "escape.html"),
  );
  const services = yield* Layer.build(WorkspaceGuard.layer(workspaceDir));
  const guard = Context.get(services, WorkspaceGuard);
  return { fs, pathService, guard, workspaceDir, outsideDir };
});

const verifyUrlBuilderCases = Effect.gen(function* () {
  const loopback = yield* buildBrowserTargetUrl({ port: 4173, path: "app?ok=1" });
  expect(loopback.href).toBe("http://127.0.0.1:4173/app?ok=1");

  const ipv6 = yield* buildBrowserTargetUrl({ port: 3000, host: "::1", path: "/health" });
  expect(ipv6.href).toBe("http://[::1]:3000/health");

  const bothErr = yield* Effect.flip(
    buildBrowserTargetUrl({ port: 3000, url: "http://127.0.0.1:3000/" }),
  );
  expect(bothErr.message).toContain("not both");

  const invalidPortErr = yield* Effect.flip(buildBrowserTargetUrl({ port: 70_000 }));
  expect(invalidPortErr.message).toContain("65535");
});

const verifyFileConfinement = Effect.fn("BrowserGuardTest.verifyFiles")(function* (params: {
  readonly guard: WorkspaceGuard["Service"];
  readonly workspaceDir: string;
  readonly outsideDir: string;
  readonly pathService: Path.Path;
}) {
  const { guard, workspaceDir, outsideDir, pathService } = params;
  const safeFile = pathToFileURL(pathService.join(workspaceDir, "index.html"));
  yield* assertAllowedBrowserUrl({ parsedUrl: safeFile, config: DEFAULT_RESOLVED_CONFIG, guard });

  const outsideFile = pathToFileURL(pathService.join(outsideDir, "secret.html"));
  const outsideErr = yield* Effect.flip(
    assertAllowedBrowserUrl({ parsedUrl: outsideFile, config: DEFAULT_RESOLVED_CONFIG, guard }),
  );
  expect(outsideErr.message.length).toBeGreaterThan(0);

  const symlinkFile = pathToFileURL(pathService.join(workspaceDir, "escape.html"));
  const symlinkErr = yield* Effect.flip(
    assertAllowedBrowserUrl({ parsedUrl: symlinkFile, config: DEFAULT_RESOLVED_CONFIG, guard }),
  );
  expect(symlinkErr.message.length).toBeGreaterThan(0);
});

const verifyHostConfinement = Effect.fn("BrowserGuardTest.verifyHosts")(function* (
  guard: WorkspaceGuard["Service"],
) {
  yield* assertAllowedBrowserUrl({
    parsedUrl: new URL("http://localhost:5173/"),
    config: DEFAULT_RESOLVED_CONFIG,
    guard,
  });

  const externalErr = yield* Effect.flip(
    assertAllowedBrowserUrl({
      parsedUrl: new URL("https://evil.example.com/"),
      config: DEFAULT_RESOLVED_CONFIG,
      guard,
    }),
  );
  expect(externalErr.message).toContain("disallowed external host");

  const allowedByConfig = resolveHarnessConfig({
    raw: { browser: { allowedHosts: ["localhost", "*.example.com"] } },
  });
  yield* assertAllowedBrowserUrl({
    parsedUrl: new URL("https://app.example.com/"),
    config: allowedByConfig,
    guard,
  });

  const allowedByFlag = resolveHarnessConfig({
    raw: {},
    overrides: { allowExternalBrowser: true },
  });
  yield* assertAllowedBrowserUrl({
    parsedUrl: new URL("https://any.example.org/"),
    config: allowedByFlag,
    guard,
  });

  const schemeErr = yield* Effect.flip(
    assertAllowedBrowserUrl({
      parsedUrl: new URL("javascript:alert(1)"),
      config: allowedByFlag,
      guard,
    }),
  );
  expect(schemeErr.message).toContain("disallowed scheme");
});

const verifyArtifacts = Effect.fn("BrowserGuardTest.verifyArtifacts")(function* (fx: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly guard: WorkspaceGuard["Service"];
}) {
  const saved = yield* saveEvidenceBytesAtPath({
    fs: fx.fs,
    pathService: fx.pathService,
    guard: fx.guard,
    targetPath: ".harness/artifacts/shots/check.png",
    bytes: new Uint8Array([137, 80, 78, 71]),
  });
  expect(saved).toBe(".harness/artifacts/shots/check.png");
  const badArtifact = yield* Effect.flip(
    saveEvidenceBytesAtPath({
      fs: fx.fs,
      pathService: fx.pathService,
      guard: fx.guard,
      targetPath: "src/outside.png",
      bytes: new Uint8Array([1, 2]),
    }),
  );
  expect(badArtifact.message).toContain(".harness/artifacts/");
});

const verifyFormattingAndChromium = Effect.gen(function* () {
  const diff = computeAriaDiff({
    previous: '- heading "Home"\n- button "Go" [ref=e2]',
    current: '- heading "Home"\n- text "Done"\n- button "Go" [ref=e2]',
  });
  expect(diff).toContain('+ - text "Done"');
  expect(computeAriaDiff({ previous: "same", current: "same" })).toBe("(no ARIA changes)");

  const telemetryText = formatTelemetryBlock({
    title: "Telemetry",
    snapshot: {
      consoleErrors: [{ seq: 1, kind: "console", level: "error", text: "boom" }],
      networkFailures: [],
      dialogs: [],
    },
  });
  expect(telemetryText).toContain("untrusted page output");
  expect(telemetryText).toContain("boom");

  const fx = yield* setupGuardFixture();
  const fakeChrome = fx.pathService.join(fx.workspaceDir, "fake-chromium");
  yield* fx.fs.writeFileString(fakeChrome, "#!/bin/sh\n");
  const playwright = yield* loadPlaywrightCore;
  const resolved = yield* resolveChromiumExecutablePath({
    fs: fx.fs,
    pathService: fx.pathService,
    playwright,
    env: { PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: fakeChrome },
  });
  expect(resolved).toBe(fakeChrome);
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 3 unit: browser URL builder, SSRF guard, artifacts, and formatting",
  (it) => {
    it.effect("builds structured URLs and enforces host + file confinement", () =>
      Effect.gen(function* () {
        yield* verifyUrlBuilderCases;
        const fx = yield* setupGuardFixture();
        yield* verifyHostConfinement(fx.guard);
        yield* verifyFileConfinement(fx);
        yield* verifyArtifacts(fx);
      }),
    );

    it.effect(
      "computes ARIA diffs, frames telemetry as untrusted, and resolves Chromium",
      () => verifyFormattingAndChromium,
    );
  },
);
