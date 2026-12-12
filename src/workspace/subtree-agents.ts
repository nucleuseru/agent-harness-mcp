import {
  Array as Arr,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Ref,
  Result,
  String as Str,
} from "effect";

import { WorkspaceGuard } from "./confinement";

const MAX_SUBTREE_AGENTS_CHARS = 3_000;
const SUBTREE_TOOLS: ReadonlyArray<string> = ["read", "read_many", "edit", "multi_edit", "write"];

export interface SubtreeAgentsService {
  readonly collectForCall: (tool: string, params: unknown) => Effect.Effect<Option.Option<string>>;
}

const extractTargetPaths = (params: unknown): ReadonlyArray<string> => {
  if (!Predicate.isObject(params)) {
    return [];
  }
  const direct = Predicate.isString(params["path"]) ? [params["path"]] : [];
  const files = Arr.isArray(params["files"]) ? params["files"] : [];
  const nested = Arr.filterMap(files, (entry) =>
    Predicate.isObject(entry) && Predicate.isString(entry["path"])
      ? Result.succeed(entry["path"])
      : Result.failVoid,
  );
  return [...direct, ...nested];
};

const ancestorSubdirs = (
  pathService: Path.Path,
  root: string,
  safeTarget: string,
): ReadonlyArray<string> => {
  const relative = pathService.relative(root, safeTarget);
  if (relative.length === 0 || Str.startsWith("..")(relative)) {
    return [];
  }
  const segments = Arr.filter(
    Str.split("/")(Str.replaceAll("\\", "/")(relative)),
    (seg) => seg.length > 0 && seg !== ".",
  );
  const dirs: Array<string> = [];
  let current = "";
  for (let index = 0; index < segments.length - 1; index += 1) {
    const seg = segments[index];
    if (seg === undefined) {
      continue;
    }
    current = current.length === 0 ? seg : `${current}/${seg}`;
    dirs.push(current);
  }
  return dirs;
};

const readAgentsIfPresent = (
  fs: FileSystem.FileSystem,
  guard: WorkspaceGuard["Service"],
  subdir: string,
): Effect.Effect<Option.Option<{ readonly relativePath: string; readonly content: string }>> => {
  const relativePath = `${subdir}/AGENTS.md`;
  return guard.resolveContainedPath(relativePath).pipe(
    Effect.flatMap((safePath) => fs.readFileString(safePath, "utf8")),
    Effect.map((raw) => {
      const trimmed = Str.trim(raw);
      if (trimmed.length === 0) {
        return Option.none<{ readonly relativePath: string; readonly content: string }>();
      }
      const content =
        trimmed.length > MAX_SUBTREE_AGENTS_CHARS
          ? `${Str.slice(0, MAX_SUBTREE_AGENTS_CHARS)(trimmed)}\n...[truncated]`
          : trimmed;
      return Option.some({ relativePath, content });
    }),
    Effect.orElseSucceed(() =>
      Option.none<{ readonly relativePath: string; readonly content: string }>(),
    ),
  );
};

const collectSubdirs = Effect.fnUntraced(function* (
  pathService: Path.Path,
  guard: WorkspaceGuard["Service"],
  paths: ReadonlyArray<string>,
) {
  const unique = new Set<string>();
  for (const target of paths) {
    const resolved = yield* guard
      .resolveContainedPath(target, { allowMissingLeaf: true })
      .pipe(Effect.option);
    if (Option.isNone(resolved)) {
      continue;
    }
    for (const dir of ancestorSubdirs(pathService, guard.rootRealPath, resolved.value)) {
      unique.add(dir);
    }
  }
  return [...unique];
});

const makeCollectForCall = (deps: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly guard: WorkspaceGuard["Service"];
  readonly seenRef: Ref.Ref<ReadonlySet<string>>;
}) =>
  Effect.fnUntraced(function* (
    tool: string,
    params: unknown,
  ): Effect.fn.Return<Option.Option<string>> {
    if (!Arr.contains(SUBTREE_TOOLS, tool)) {
      return Option.none<string>();
    }
    const paths = extractTargetPaths(params);
    if (paths.length === 0) {
      return Option.none<string>();
    }
    const subdirs = yield* collectSubdirs(deps.pathService, deps.guard, paths);
    const unseen = yield* Ref.modify(
      deps.seenRef,
      (seen): readonly [ReadonlyArray<string>, ReadonlySet<string>] => {
        const fresh = Arr.filter(subdirs, (dir) => !seen.has(dir));
        if (fresh.length === 0) {
          return [[], seen];
        }
        const next = new Set(seen);
        for (const dir of fresh) {
          next.add(dir);
        }
        return [fresh, next];
      },
    );
    if (unseen.length === 0) {
      return Option.none<string>();
    }
    const found = yield* Effect.forEach(
      unseen,
      (dir) => readAgentsIfPresent(deps.fs, deps.guard, dir),
      { concurrency: 4 },
    );
    const loaded = Arr.getSomes(found);
    if (loaded.length === 0) {
      return Option.none<string>();
    }
    const formatted = Arr.map(
      loaded,
      (item) => `[Subtree guidance (${item.relativePath})]\n${item.content}`,
    );
    return Option.some(Arr.join(formatted, "\n\n"));
  });

/**
 * Discovers and injects nested subdirectory `AGENTS.md` files once per session when tools
 * first read or edit inside that subtree.
 *
 * @stability unstable
 */
export class SubtreeAgents extends Context.Service<SubtreeAgents, SubtreeAgentsService>()(
  "web-agent-harness/workspace/subtree-agents/SubtreeAgents",
) {
  /** @stability unstable */
  static readonly layer: Layer.Layer<
    SubtreeAgents,
    never,
    FileSystem.FileSystem | Path.Path | WorkspaceGuard
  > = Layer.effect(
    SubtreeAgents,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const guard = yield* WorkspaceGuard;
      const seenRef = yield* Ref.make<ReadonlySet<string>>(new Set());
      return SubtreeAgents.of({
        collectForCall: makeCollectForCall({ fs, pathService, guard, seenRef }),
      });
    }),
  );
}
