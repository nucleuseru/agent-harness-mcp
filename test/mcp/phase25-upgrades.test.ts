import { NodeServices } from "@effect/platform-node";
import { describe, expect, it as unitIt, layer } from "@effect/vitest";
import { Effect, FileSystem, Path, String as Str } from "effect";

import { findUniqueEditSpan } from "../../src/fs/edit-matching";
import { applyAffectedMode } from "../../src/workspace/verify-runner";
import {
  acquireTestApp,
  callTool,
  initializeSession,
  makeConfig,
  type WebHandler,
} from "../helpers/mcp-test-client";

describe("two-tier edit matching and affected verify", () => {
  unitIt("matches exact text first and falls back to trimmed-line block matching", () => {
    const base = "function demo() {\n    const x = 1;\n    return x;\n}\n";
    const trimmed = findUniqueEditSpan({ baseLf: base, oldLf: "  const x = 1;\n  return x;" });
    expect(trimmed.kind).toBe("found");
    if (trimmed.kind === "found") {
      expect(Str.slice(trimmed.span.start, trimmed.span.end)(base)).toBe(
        "    const x = 1;\n    return x;",
      );
    }

    const dup = "  a()\n  b()\n  a()\n  b()\n";
    expect(findUniqueEditSpan({ baseLf: dup, oldLf: "a()\nb()" })).toEqual({ kind: "ambiguous" });
  });

  unitIt("rewrites Vitest test checks to --changed in affected mode", () => {
    const rewritten = applyAffectedMode({
      checks: [
        { name: "lint", command: "pnpm lint" },
        { name: "test", command: "pnpm test" },
      ],
      manager: "pnpm",
      testScript: "vitest run",
    });
    expect(rewritten).toEqual([
      { name: "lint", command: "pnpm lint" },
      { name: "test", command: "pnpm test --changed" },
    ]);
  });
});

const createUpgradeWorkspace = Effect.fn("Phase25Upgrades.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-p25-" });
  const workspaceDir = pathService.join(base, "workspace");
  yield* fs.makeDirectory(workspaceDir, { recursive: true });
  return { fs, pathService, workspaceDir };
});

const assertStaleRejections = Effect.fn("Phase25Upgrades.assertStale")(function* (
  handler: WebHandler,
  sessionId: string | null,
) {
  const calls = [
    { name: "edit", args: { path: "note.txt", edits: [{ oldText: "initial", newText: "next" }] } },
    { name: "write", args: { path: "note.txt", content: "overwrite\n" } },
    {
      name: "multi_edit",
      args: { files: [{ path: "note.txt", edits: [{ oldText: "modified", newText: "x" }] }] },
    },
  ];
  for (const [index, call] of calls.entries()) {
    const res = yield* callTool({
      handler,
      id: 10 + index,
      name: call.name,
      args: call.args,
      sessionId,
    });
    expect(res.isError, call.name).toBe(true);
    expect(res.content[0]?.text, call.name).toContain("changed externally");
  }
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 2.5 P1: multi_edit trimmed-block fallback",
  (scopedIt) => {
    scopedIt.effect("supports whitespace-trimmed multi_edit fallback", () =>
      Effect.gen(function* () {
        const { fs, pathService, workspaceDir } = yield* createUpgradeWorkspace();
        const filePath = pathService.join(workspaceDir, "app.ts");
        yield* fs.writeFileString(
          filePath,
          "function run() {\n    const a = 1;\n    return a;\n}\n",
        );

        const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
        const { sessionId } = yield* initializeSession({ handler: app.handler });

        const edited = yield* callTool({
          handler: app.handler,
          id: 2,
          name: "multi_edit",
          args: {
            files: [
              {
                path: "app.ts",
                edits: [
                  {
                    oldText: "const a = 1;\nreturn a;",
                    newText: "    const a = 2;\n    return a;",
                  },
                ],
              },
            ],
          },
          sessionId,
        });
        expect(edited.isError).toBe(false);
        const updated = yield* fs.readFileString(filePath, "utf8");
        expect(updated).toContain("const a = 2;");
      }),
    );
  },
);

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 2.5 P1: file staleness checks",
  (scopedIt) => {
    scopedIt.effect(
      "detects externally modified files after read and allows edit after re-read",
      () =>
        Effect.gen(function* () {
          const { fs, pathService, workspaceDir } = yield* createUpgradeWorkspace();
          const filePath = pathService.join(workspaceDir, "note.txt");
          yield* fs.writeFileString(filePath, "initial\n");

          const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
          const { sessionId } = yield* initializeSession({ handler: app.handler });

          yield* callTool({
            handler: app.handler,
            id: 2,
            name: "read",
            args: { path: "note.txt" },
            sessionId,
          });
          yield* fs.writeFileString(filePath, "modified externally\n");
          yield* assertStaleRejections(app.handler, sessionId);

          yield* callTool({
            handler: app.handler,
            id: 20,
            name: "read",
            args: { path: "note.txt" },
            sessionId,
          });
          const freshEdit = yield* callTool({
            handler: app.handler,
            id: 21,
            name: "edit",
            args: {
              path: "note.txt",
              edits: [{ oldText: "modified externally", newText: "updated" }],
            },
            sessionId,
          });
          expect(freshEdit.isError).toBe(false);
        }),
    );
  },
);

const verifyTestCommands = () => {
  const parallel =
    "node -e \"const fs=require('node:fs'); fs.writeFileSync(process.argv[1], String(Date.now())); setTimeout(()=>{}, 150);\"";
  return [
    {
      name: "typecheck",
      command: `${parallel} a.time && node -e "console.log(process.env.AI_AGENT + ':' + process.env.NO_COLOR)"`,
    },
    { name: "lint", command: `${parallel} b.time` },
    {
      name: "fail-head-tail",
      command:
        "node -e \"console.error('HEAD_ROOT_CAUSE'); console.error('z'.repeat(20000)); console.error('TAIL_SUMMARY'); process.exit(1)\"",
    },
  ];
};

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 2.5 P1: verify upgrades",
  (scopedIt) => {
    scopedIt.effect(
      "injects env, preserves head_tail errors, and parallelizes read-only checks",
      () =>
        Effect.gen(function* () {
          const { fs, pathService, workspaceDir } = yield* createUpgradeWorkspace();
          const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
          const { sessionId } = yield* initializeSession({ handler: app.handler });

          const res = yield* callTool({
            handler: app.handler,
            id: 2,
            name: "verify",
            args: { includePassingOutput: true, commands: verifyTestCommands() },
            sessionId,
          });

          expect(res.isError).toBe(false);
          const report = res.content[0]?.text ?? "";
          expect(report).toContain("1:1");
          expect(report).toContain("HEAD_ROOT_CAUSE");
          expect(report).toContain("TAIL_SUMMARY");

          const rawA = yield* fs.readFileString(pathService.join(workspaceDir, "a.time"), "utf8");
          const rawB = yield* fs.readFileString(pathService.join(workspaceDir, "b.time"), "utf8");
          expect(Math.abs(Number(rawA) - Number(rawB))).toBeLessThan(120);
        }),
    );
  },
);
