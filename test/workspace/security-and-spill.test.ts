import { NodeServices } from "@effect/platform-node";
import { describe, expect, it, layer } from "@effect/vitest";
import { Array as Arr, Effect, FileSystem, Path, String as Str } from "effect";

import { isProtectedWritePath } from "../../src/fs/protected-paths";
import { redactSecrets, scrubEnv } from "../../src/workspace/env-scrub";
import { capWithSpill } from "../../src/workspace/output-spill";

const SECRET_SHORT = "wah-secret-1234";
const SECRET_LONG = "wah-secret-1234-extended-tail";

describe("protected paths", () => {
  it("flags git hooks/config, harness dir/config, dotenv files, and key material", () => {
    for (const path of [
      ".git",
      ".git/hooks/pre-commit",
      ".git/config",
      ".harness",
      ".harness/config.json",
      ".env",
      ".env.local",
      "apps/web/.env.production",
      "certs/server.pem",
      "certs/SERVER.PEM",
      "deploy/id.key",
    ]) {
      expect(isProtectedWritePath(path), path).toBe(true);
    }
    for (const path of [
      "src/index.ts",
      ".env.example",
      ".git/HEAD",
      ".harness/outputs/bash-1-abcd1234.log",
      "keyboard.ts",
    ]) {
      expect(isProtectedWritePath(path), path).toBe(false);
    }
  });
});

describe("env scrubbing and redaction", () => {
  it("drops sensitive variables unless allowlisted", () => {
    const env = {
      PATH: "/usr/bin",
      OPENAI_API_KEY: "k",
      GITHUB_TOKEN: "t",
      AWS_REGION: "eu",
      GEMINI_MODEL: "m",
      MY_SECRET: "s",
    };
    expect(scrubEnv({ env })).toEqual({ PATH: "/usr/bin" });
    expect(scrubEnv({ env, allowlist: ["AWS_REGION"] })).toEqual({
      PATH: "/usr/bin",
      AWS_REGION: "eu",
    });
  });

  it("redacts overlapping secrets, private keys, and token prefixes cleanly", () => {
    const text = Arr.join(
      [
        `long=${SECRET_LONG} short=${SECRET_SHORT}`,
        "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
        "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      ],
      "\n",
    );
    const redacted = redactSecrets({ text, secretValues: [SECRET_SHORT, SECRET_LONG] });
    expect(redacted).not.toContain("extended-tail");
    expect(redacted).not.toContain(SECRET_SHORT);
    expect(redacted).not.toContain("abc\n");
    expect(redacted).not.toContain("ghp_");
  });
});

layer(NodeServices.layer, { excludeTestServices: true })("output spill", (scopedIt) => {
  scopedIt.effect("supports head_tail, creates .gitignore, and prunes past maxFiles", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const rootRealPath = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-spill-" });
      const payload = `HEAD_MARKER_${Str.repeat(500)("x")}_TAIL_MARKER`;

      const capped = yield* capWithSpill({
        fs,
        pathService,
        rootRealPath,
        tool: "bash",
        text: payload,
        policy: { maxBytes: 100, strategy: "head_tail" },
        maxFiles: 3,
      });
      expect(capped).toContain("HEAD_MARKER");
      expect(capped).toContain("TAIL_MARKER");
      expect(capped).toContain("bytes omitted");

      const spillDir = pathService.join(rootRealPath, ".harness", "outputs");
      const gitignore = yield* fs.readFileString(pathService.join(spillDir, ".gitignore"));
      expect(gitignore).toBe("*\n");

      for (let index = 0; index < 5; index += 1) {
        yield* capWithSpill({
          fs,
          pathService,
          rootRealPath,
          tool: "grep",
          text: `${index}_${Str.repeat(200)("y")}`,
          policy: { maxBytes: 50, strategy: "head" },
          maxFiles: 3,
        });
      }

      const entries = yield* fs.readDirectory(spillDir);
      const logs = Arr.filter(entries, (name) => Str.endsWith(".log")(name));
      expect(logs).toHaveLength(3);
    }),
  );
});
