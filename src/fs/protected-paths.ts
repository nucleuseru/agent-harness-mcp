import { Array as Arr, Option, String as Str } from "effect";

const TEMPLATE_ENV_SUFFIXES = [".example", ".sample", ".template"] as const;
const SECRET_FILE_SUFFIXES = [".pem", ".key"] as const;

const isEnvFile = (name: string): boolean =>
  (name === ".env" || Str.startsWith(".env.")(name)) &&
  !Arr.some(TEMPLATE_ENV_SUFFIXES, (suffix) => Str.endsWith(suffix)(name));

const isGitProtected = (segments: ReadonlyArray<string>): boolean => {
  const gitIndex = Arr.findFirstIndex(segments, (segment) => segment === ".git");
  if (Option.isNone(gitIndex)) {
    return false;
  }
  const next = segments[gitIndex.value + 1];
  return next === undefined || next === "hooks" || next === "config";
};

const isHarnessProtected = (segments: ReadonlyArray<string>): boolean => {
  if (segments[0] !== ".harness") {
    return false;
  }
  return segments.length === 1 || segments[1] === "config.json";
};

/**
 * True when a workspace-relative path must never be written through the harness file tools:
 * git hooks/config, harness metadata, dotenv files, and key material.
 */
export const isProtectedWritePath = (relativePath: string): boolean => {
  const segments = Arr.filter(
    Str.split("/")(Str.replaceAll("\\", "/")(relativePath)),
    (segment) => segment.length > 0 && segment !== ".",
  );
  const name = Arr.last(segments);
  if (Option.isNone(name)) {
    return false;
  }
  const lowerName = Str.toLowerCase(name.value);
  return (
    isGitProtected(segments) ||
    isHarnessProtected(segments) ||
    isEnvFile(name.value) ||
    Arr.some(SECRET_FILE_SUFFIXES, (suffix) => Str.endsWith(suffix)(lowerName))
  );
};
