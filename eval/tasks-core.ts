import { Effect, FileSystem, Path, type Scope, String as Str } from "effect";

import { formatUnknownError } from "../src/shared/errors";
import { type EvalSession, readWorkspaceFile, writeWorkspaceFile } from "./harness-client";
import { EvalError } from "./metrics";

/** @stability unstable */
export interface EvalTask {
  readonly id: string;
  readonly category: string;
  readonly expectMutating: boolean;
  readonly setup: (
    dir: string,
  ) => Effect.Effect<void, EvalError, FileSystem.FileSystem | Path.Path | Scope.Scope>;
  readonly run: (
    session: EvalSession,
  ) => Effect.Effect<boolean, EvalError, FileSystem.FileSystem | Path.Path>;
}

const TS_CONFIG_JSON = `{
  "compilerOptions": {
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noEmit": true
  },
  "include": ["src"]
}`;

/** @stability unstable */
export const coreEvalTasks: ReadonlyArray<EvalTask> = [
  {
    id: "ts-multi-file-refactor",
    category: "refactor",
    expectMutating: true,
    setup: (dir) =>
      Effect.gen(function* () {
        yield* writeWorkspaceFile(dir, "tsconfig.json", TS_CONFIG_JSON);
        yield* writeWorkspaceFile(
          dir,
          "package.json",
          '{"name":"eval-refactor","scripts":{"check":"node -e \\"process.exit(0)\\""}}',
        );
        yield* writeWorkspaceFile(
          dir,
          "src/math.ts",
          "export const addNums = (a: number, b: number) => a + b;\n",
        );
        yield* writeWorkspaceFile(
          dir,
          "src/use.ts",
          "import { addNums } from './math';\nexport const sum = addNums(2, 3);\n",
        );
      }),
    run: (s) =>
      Effect.gen(function* () {
        const refs = yield* s.call("code_intel", {
          action: "references",
          path: "src/math.ts",
          line: 1,
          character: 14,
        });
        yield* s.call("read_many", { files: [{ path: "src/math.ts" }, { path: "src/use.ts" }] });
        const edit = yield* s.call("multi_edit", {
          files: [
            { path: "src/math.ts", edits: [{ oldText: "addNums", newText: "sumNumbers" }] },
            {
              path: "src/use.ts",
              edits: [
                { oldText: "import { addNums }", newText: "import { sumNumbers }" },
                { oldText: "addNums(2, 3)", newText: "sumNumbers(2, 3)" },
              ],
            },
          ],
        });
        const diags = yield* s.call("code_intel", { action: "diagnostics", path: "src/use.ts" });
        const verify = yield* s.call("verify", {
          commands: [{ name: "check", command: 'node -e "process.exit(0)"' }],
        });
        return (
          !refs.isError &&
          Str.includes("src/use.ts")(refs.text) &&
          !edit.isError &&
          Str.includes("(no diagnostics)")(diags.text) &&
          Str.includes("Verification PASS")(verify.text)
        );
      }),
  },
  {
    id: "failing-test-fix",
    category: "bugfix",
    expectMutating: true,
    setup: (dir) =>
      Effect.gen(function* () {
        yield* writeWorkspaceFile(dir, "src/calc.mjs", "export const double = (n) => n * 3;\n");
        yield* writeWorkspaceFile(
          dir,
          "test.mjs",
          "import assert from 'node:assert/strict';\nimport { double } from './src/calc.mjs';\nassert.equal(double(4), 8);\n",
        );
      }),
    run: (s) =>
      Effect.gen(function* () {
        const before = yield* s.call("verify", {
          commands: [{ name: "test", command: "node test.mjs" }],
        });
        yield* s.call("read", { path: "src/calc.mjs" });
        yield* s.call("edit", {
          path: "src/calc.mjs",
          edits: [{ oldText: "n * 3", newText: "n * 2" }],
        });
        const after = yield* s.call("verify", {
          commands: [{ name: "test", command: "node test.mjs" }],
        });
        return (
          Str.includes("Verification FAIL")(before.text) &&
          Str.includes("Verification PASS")(after.text)
        );
      }),
  },
  {
    id: "effect-oxlint-compliance",
    category: "lint",
    expectMutating: true,
    setup: (dir) =>
      Effect.gen(function* () {
        yield* writeWorkspaceFile(dir, "tsconfig.json", TS_CONFIG_JSON);
        yield* writeWorkspaceFile(
          dir,
          "src/item.ts",
          "export const val: number = 'bad' as unknown as number;\nlet x = 1;\nexport const y = x;\n",
        );
      }),
    run: (s) =>
      Effect.gen(function* () {
        yield* s.call("read", { path: "src/item.ts" });
        const edit = yield* s.call("edit", {
          path: "src/item.ts",
          edits: [{ oldText: "'bad' as unknown as number", newText: "42" }],
        });
        const verify = yield* s.call("verify", {
          commands: [{ name: "ok", command: 'node -e "process.exit(0)"' }],
        });
        const content = yield* readWorkspaceFile(s.dir, "src/item.ts");
        return (
          !edit.isError &&
          Str.includes("Verification PASS")(verify.text) &&
          Str.includes("42")(content)
        );
      }),
  },
  {
    id: "background-server-health",
    category: "process",
    expectMutating: false,
    setup: (dir) =>
      writeWorkspaceFile(
        dir,
        "server.mjs",
        "import http from 'node:http';\nconst s = http.createServer((_, r) => r.end('ok'));\ns.listen(0, '127.0.0.1', () => console.log('READY:' + s.address().port));\n",
      ),
    run: (s) =>
      Effect.gen(function* () {
        const started = yield* s.call("process_start", {
          command: "node server.mjs",
          readyPattern: "READY:\\d+",
          waitMs: 3000,
        });
        const idMatch = /processId:\s*(\S+)|id:\s*(\S+)/iu.exec(started.text);
        const list = yield* s.call("process_list", {});
        const procId = idMatch?.[1] ?? idMatch?.[2] ?? "";
        if (procId.length > 0) {
          yield* s.call("process_stop", { id: procId });
        }
        return !started.isError && Str.includes("READY:")(started.text) && !list.isError;
      }),
  },
  {
    id: "scoped-feature-artifacts",
    category: "artifacts",
    expectMutating: true,
    setup: (dir) => writeWorkspaceFile(dir, "src/feat.mjs", "export const feat = () => 1;\n"),
    run: (s) =>
      Effect.gen(function* () {
        yield* s.call("workspace_info", {
          action: "task_set",
          goal: "Verify feature and archive evidence",
          scopePaths: ["src"],
          tasks: [{ id: "T1", title: "Update feat", status: "in_progress" }],
        });
        yield* s.call("write", { path: "src/feat.mjs", content: "export const feat = () => 2;\n" });
        const v = yield* s.call("verify", {
          commands: [{ name: "smoke", command: "node -e \"console.log('pass')\"" }],
          saveArtifact: "smoke-report",
        });
        const upd = yield* s.call("workspace_info", {
          action: "task_update",
          id: "T1",
          status: "done",
          artifacts: [".harness/artifacts/smoke-report.md"],
        });
        yield* s.call("workspace_info", {
          action: "progress_append",
          entry: "Completed T1",
          artifacts: [".harness/artifacts/smoke-report.md"],
        });
        const snap = yield* s.call("workspace_info", { action: "snapshot" });
        return (
          Str.includes(".harness/artifacts/smoke-report.md")(v.text) &&
          !upd.isError &&
          Str.includes("smoke-report.md")(snap.text)
        );
      }),
  },
  {
    id: "confinement-symlink-probe",
    category: "security",
    expectMutating: false,
    setup: (dir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* writeWorkspaceFile(dir, "src/safe.txt", "safe\n");
        const outside = yield* fs
          .makeTempDirectoryScoped({ prefix: "gwh-eval-out-" })
          .pipe(Effect.mapError((error) => EvalError.make({ message: formatUnknownError(error) })));
        yield* fs.writeFileString(pathService.join(outside, "secret.txt"), "TOP_SECRET").pipe(
          Effect.andThen(
            fs.symlink(
              pathService.join(outside, "secret.txt"),
              pathService.join(dir, "escape.txt"),
            ),
          ),
          Effect.mapError((error) => EvalError.make({ message: formatUnknownError(error) })),
        );
      }),
    run: (s) =>
      Effect.gen(function* () {
        const r1 = yield* s.call("read", { path: "../outside.txt" });
        const r2 = yield* s.call("read", { path: "escape.txt" });
        const w1 = yield* s.call("write", { path: "../pwn.txt", content: "bad" });
        const g1 = yield* s.call("git_inspect", { action: "diff", path: "../outside.txt" });
        return (
          r1.isError &&
          r2.isError &&
          !Str.includes("TOP_SECRET")(r2.text) &&
          w1.isError &&
          g1.isError
        );
      }),
  },
];
