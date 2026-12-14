import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Array as Arr, Context, Effect, FileSystem, Layer, Path } from "effect";

import { WorkspaceGuard } from "../../src/workspace/confinement";
import { discoverWorkspaceSkills } from "../../src/workspace/skills";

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

layer(NodeServices.layer, { excludeTestServices: true })("Workspace skills cycle guard", (it) => {
  it.effect("terminates cleanly on cyclic skill directory symlinks without missing skills", () =>
    verifySkillCycleTermination(),
  );
});
