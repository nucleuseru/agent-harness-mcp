import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer, Option, Path } from "effect";

import { LspManager } from "../../src/lsp/manager";
import {
  diffDiagnostics,
  formatDiagnosticLine,
  type LspDiagnostic,
  uriToRelativePath,
} from "../../src/lsp/protocol";
import { WorkspaceConfig } from "../../src/workspace/config";
import { WorkspaceGuard } from "../../src/workspace/confinement";

const TS_CONFIG = `{
  "compilerOptions": {
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noEmit": true
  },
  "include": ["src"]
}`;

const createTsWorkspace = Effect.fn("LspTest.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-lsp-" });
  yield* fs.makeDirectory(pathService.join(dir, ".harness"), { recursive: true });
  yield* fs.makeDirectory(pathService.join(dir, "src"), { recursive: true });
  yield* fs.writeFileString(
    pathService.join(dir, ".harness", "config.json"),
    '{"lsp":{"enabled":true,"oxlint":false,"postEditTimeoutMs":4000}}',
  );
  yield* fs.writeFileString(pathService.join(dir, "tsconfig.json"), TS_CONFIG);
  yield* fs.writeFileString(
    pathService.join(dir, "src", "lib.ts"),
    "export const greet = (name: string): string => `hi ${name}`;\n",
  );
  yield* fs.writeFileString(
    pathService.join(dir, "src", "main.ts"),
    "import { greet } from './lib';\nexport const msg = greet('world');\n",
  );
  return { fs, pathService, dir };
});

const testProtocolHelpers = Effect.fn("LspTest.protocol")(function* () {
  const pathService = yield* Path.Path;
  const existing: LspDiagnostic = {
    range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } },
    severity: 1,
    code: 2322,
    source: "ts",
    message: "Pre-existing error",
  };
  const added: LspDiagnostic = {
    range: { start: { line: 4, character: 6 }, end: { line: 4, character: 10 } },
    severity: 1,
    code: 2304,
    source: "ts",
    message: "Cannot find name 'oops'.",
  };
  const infoOnly: LspDiagnostic = {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    severity: 3,
    message: "Hint",
  };

  const diffed = diffDiagnostics({
    baseline: [existing],
    current: [existing, added, infoOnly],
  });
  expect(diffed).toHaveLength(1);
  expect(formatDiagnosticLine({ relPath: "src/a.ts", diag: diffed[0] ?? added })).toContain(
    "src/a.ts:5:7 error [ts(2304)]: Cannot find name 'oops'.",
  );

  const inside = uriToRelativePath({
    uri: "file:///repo/src/a.ts",
    pathService,
    rootRealPath: "/repo",
  });
  const outside = uriToRelativePath({
    uri: "file:///etc/passwd",
    pathService,
    rootRealPath: "/repo",
  });
  expect(Option.getOrUndefined(inside)).toBe("src/a.ts");
  expect(Option.isNone(outside)).toBe(true);
});

const testLspNavigationAndDiff = Effect.fn("LspTest.navigation")(function* () {
  const { fs, pathService, dir } = yield* createTsWorkspace();
  const base = Layer.mergeAll(WorkspaceConfig.layer(dir), WorkspaceGuard.layer(dir));
  const lspLayer = LspManager.layer.pipe(Layer.provideMerge(base));
  const services = yield* Layer.build(lspLayer);
  const lsp = Context.get(services, LspManager);

  const mainPath = pathService.join(dir, "src", "main.ts");
  const libPath = pathService.join(dir, "src", "lib.ts");

  const outline = yield* lsp.outline(libPath);
  expect(outline).toContain("greet");

  const def = yield* lsp.definition({ safePath: mainPath, line: 2, character: 20 });
  expect(def).toContain("src/lib.ts:1:14");

  const refs = yield* lsp.references({ safePath: libPath, line: 1, character: 14 });
  expect(refs).toContain("src/main.ts");

  const syms = yield* lsp.workspaceSymbols("greet");
  expect(syms).toContain("greet");
  expect(syms).toContain("src/lib.ts");

  const prev = yield* fs.readFileString(mainPath, "utf8");
  const broken = `${prev}export const bad: number = 'oops';\n`;
  yield* fs.writeFileString(mainPath, broken);

  const firstDiags = yield* lsp.afterEdit([
    { safePath: mainPath, previousText: prev, currentText: broken },
  ]);
  expect(Option.isSome(firstDiags)).toBe(true);
  expect(Option.getOrElse(firstDiags, () => "")).toContain("2322");

  const secondSameError = `${broken}export const ok = 1;\n`;
  yield* fs.writeFileString(mainPath, secondSameError);
  const repeatDiags = yield* lsp.afterEdit([
    { safePath: mainPath, previousText: broken, currentText: secondSameError },
  ]);
  expect(Option.isNone(repeatDiags)).toBe(true);
});

layer(NodeServices.layer, { excludeTestServices: true })("Phase 5: LspManager & protocol", (it) => {
  it.effect("diffs diagnostics and filters non-contained URIs", () => testProtocolHelpers());
  it.effect("runs TS 7 LSP navigation and reports only newly introduced edit errors", () =>
    testLspNavigationAndDiff(),
  );
});
