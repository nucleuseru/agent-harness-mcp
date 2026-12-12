import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Array as Arr, Context, Effect, FileSystem, Layer, Path } from "effect";
import { ChildProcessSpawner } from "effect/process";

import { initializeLspSession } from "../../src/lsp/client-session";
import type { LspManagerService } from "../../src/lsp/manager";
import { runSingleFileOxlint } from "../../src/lsp/oxlint";
import { buildRepoMap } from "../../src/lsp/repo-map";
import { WorkspaceConfig } from "../../src/workspace/config";
import { WorkspaceGuard } from "../../src/workspace/confinement";

const CUSTOM_LSP_CONFIG =
  '{"lsp":{"enabled":true,"servers":{"pyright":{"command":"pyright-langserver","extensions":[".py"]}}}}';

const STUB_LSP_MANAGER: LspManagerService = {
  capturePreEditOxlint: () => Effect.succeed(new Map()),
  afterEdit: () => Effect.succeedNone,
  outline: () => Effect.succeed("unused"),
  tryOutlineLines: () => Effect.succeedNone,
  definition: () => Effect.succeed("unused"),
  references: () => Effect.succeed("unused"),
  diagnostics: () => Effect.succeed("unused"),
  workspaceSymbols: () => Effect.succeed("unused"),
};

const verifySyncPushDiagnosticsRace = Effect.fn("LspFixTest.pushRace")(function* () {
  const uri = "file:///tmp/push-race.ts";
  const session = yield* initializeLspSession({
    serverKey: "mock-push",
    rootUri: "file:///tmp",
    rootName: "tmp",
    spawnClient: (onNotification) =>
      Effect.succeed({
        request: () => Effect.succeed({ capabilities: {} }) as Effect.Effect<never, never>,
        notify: (method) =>
          method === "textDocument/didOpen"
            ? onNotification("textDocument/publishDiagnostics", {
                uri,
                diagnostics: [
                  {
                    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
                    severity: 1,
                    message: "pushed-before-waiter",
                  },
                ],
              })
            : Effect.void,
        shutdown: Effect.void,
      }),
  });

  const seq = session.capturePublishSeq(uri);
  const synced = yield* session.syncDocument({
    uri,
    languageId: "typescript",
    text: "const x = 1;",
    notifySave: false,
  });
  expect(synced).toBe(true);
  const diagnostics = yield* session.fetchDiagnostics({ uri, timeoutMs: 50, sinceSeq: seq });
  expect(Arr.map(diagnostics, (item) => item.message)).toEqual(["pushed-before-waiter"]);
});

const verifyCustomServerRepoMap = Effect.fn("LspFixTest.repoMapExt")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-repomap-ext-" });
  yield* fs.makeDirectory(pathService.join(dir, ".harness"), { recursive: true });
  yield* fs.makeDirectory(pathService.join(dir, "src"), { recursive: true });
  yield* fs.writeFileString(pathService.join(dir, ".harness", "config.json"), CUSTOM_LSP_CONFIG);
  yield* fs.writeFileString(pathService.join(dir, "src", "app.py"), "def greet():\n  pass\n");

  const guardServices = yield* Layer.build(WorkspaceGuard.layer(dir));
  const cfgServices = yield* Layer.build(WorkspaceConfig.layer(dir));
  const map = yield* buildRepoMap({
    fs,
    pathService,
    guard: Context.get(guardServices, WorkspaceGuard),
    lsp: STUB_LSP_MANAGER,
  }).pipe(Effect.provideService(WorkspaceConfig, Context.get(cfgServices, WorkspaceConfig)));

  expect(map).toContain("src/app.py");
});

const verifyBundledOxlintFallback = Effect.fn("LspFixTest.oxlintFallback")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-oxlint-fallback-" });
  yield* fs.makeDirectory(pathService.join(dir, "src"), { recursive: true });
  const filePath = pathService.join(dir, "src", "bad.ts");
  yield* fs.writeFileString(filePath, "debugger;\nexport const value = 1;\n");
  const rootRealPath = yield* fs.realPath(dir);
  const safePath = yield* fs.realPath(filePath);

  const diagnostics = yield* runSingleFileOxlint({
    fs,
    pathService,
    spawner,
    rootRealPath,
    safePath,
    envAllowlist: [],
  });
  expect(diagnostics.length).toBeGreaterThan(0);
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "LSP and code-intel review fixes",
  (it) => {
    it.effect("returns push diagnostics emitted synchronously during syncDocument", () =>
      Effect.scoped(verifySyncPushDiagnosticsRace()),
    );

    it.effect("includes custom WorkspaceConfig lsp.servers extensions in buildRepoMap", () =>
      verifyCustomServerRepoMap(),
    );

    it.effect("falls back to bundled oxlint when workspace lacks local node_modules bin", () =>
      verifyBundledOxlintFallback(),
    );
  },
);
