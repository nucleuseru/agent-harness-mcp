import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Array as Arr, Context, Effect, FileSystem, Layer, Path } from "effect";

import { WorkspaceGuard } from "../../src/workspace/confinement";
import { discoverWorkspaceSkills } from "../../src/workspace/skills";
import {
  acquireTestApp,
  callTool,
  initializeSession,
  makeConfig,
} from "../helpers/mcp-test-client";

const verifySkillCycleTermination = Effect.fn("WorkspaceFixTest.skillCycle")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-skill-cycle-" });
  const skillsRoot = pathService.join(dir, ".agents", "skills");
  const loopDir = pathService.join(skillsRoot, "loop");
  const realSkillDir = pathService.join(skillsRoot, "valid-skill");

  yield* fs.makeDirectory(loopDir, { recursive: true });
  yield* fs.makeDirectory(realSkillDir, { recursive: true });
  yield* fs.symlink(skillsRoot, pathService.join(loopDir, "back-to-root"));
  yield* fs.writeFileString(
    pathService.join(realSkillDir, "SKILL.md"),
    "---\nname: valid-skill\ndescription: Valid skill\n---\nBody\n",
  );

  const services = yield* Layer.build(WorkspaceGuard.layer(dir));
  const guard = Context.get(services, WorkspaceGuard);
  const found = yield* discoverWorkspaceSkills(guard);
  expect(Arr.map(found, (skill) => skill.name)).toEqual(["valid-skill"]);
});

const verifyMoveFileFreshness = Effect.fn("WorkspaceFixTest.moveFresh")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-move-fresh-" });
  const sourcePath = pathService.join(dir, "src.txt");
  const destPath = pathService.join(dir, "dst.txt");
  yield* fs.writeFileString(sourcePath, "initial source");
  yield* fs.writeFileString(destPath, "initial dest");

  const app = yield* acquireTestApp(makeConfig({ cwd: dir, readOnly: false }));
  const { sessionId } = yield* initializeSession({ handler: app.handler });
  const read = (id: number, filePath: string) =>
    callTool({ handler: app.handler, id, name: "read", args: { path: filePath }, sessionId });

  yield* read(1, "src.txt");
  yield* read(2, "dst.txt");
  yield* fs.writeFileString(sourcePath, "externally modified source content");

  const staleSrc = yield* callTool({
    handler: app.handler,
    id: 3,
    name: "move_file",
    args: { source: "src.txt", destination: "other.txt" },
    sessionId,
  });
  expect(staleSrc.isError).toBe(true);
  expect(staleSrc.content[0]?.text).toContain("changed externally");

  yield* read(4, "src.txt");
  yield* fs.writeFileString(destPath, "externally modified destination content");
  const staleDest = yield* callTool({
    handler: app.handler,
    id: 5,
    name: "move_file",
    args: { source: "src.txt", destination: "dst.txt", overwrite: true },
    sessionId,
  });
  expect(staleDest.isError).toBe(true);
  expect(staleDest.content[0]?.text).toContain("changed externally");
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "Workspace skills cycle guard and move_file freshness",
  (it) => {
    it.effect("terminates cleanly on cyclic skill directory symlinks without missing skills", () =>
      verifySkillCycleTermination(),
    );

    it.effect("rejects move_file when source or overwritten destination changed since read", () =>
      verifyMoveFileFreshness(),
    );
  },
);
