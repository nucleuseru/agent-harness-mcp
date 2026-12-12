import { Array as Arr, Order, Predicate, Record as Rec, Result, String as Str } from "effect";

type EnvRecord = Readonly<Record<string, string | undefined>>;

const SENSITIVE_NAME_PATTERNS: ReadonlyArray<RegExp> = [
  /KEY/iu,
  /SECRET/iu,
  /TOKEN/iu,
  /PASSWORD/iu,
  /PASSWD/iu,
  /^AWS_/iu,
  /^GEMINI_/iu,
  /^GITHUB_TOKEN$/iu,
];

const ALLOWLIST_VARIABLE = "HARNESS_ENV_ALLOWLIST";
const MIN_REDACTABLE_LENGTH = 8;

const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu;

const TOKEN_PATTERNS: ReadonlyArray<RegExp> = [
  /\bsk-[A-Za-z0-9_-]{20,}/gu,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/gu,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/gu,
  /\bAIza[0-9A-Za-z_-]{35}/gu,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/gu,
];

/** @stability unstable */
export const isSensitiveEnvName = (name: string): boolean =>
  Arr.some(SENSITIVE_NAME_PATTERNS, (pattern) => pattern.test(name));

const definedEntries = (env: EnvRecord): ReadonlyArray<readonly [string, string]> =>
  Arr.filterMap(Rec.toEntries(env), ([name, value]) =>
    Predicate.isString(value) ? Result.succeed([name, value] as const) : Result.failVoid,
  );

/** Returns `env` without sensitive variables (unless allowlisted by exact name). */
/** @stability unstable */
export const scrubEnv = (input: {
  readonly env: EnvRecord;
  readonly allowlist?: ReadonlyArray<string>;
}): Record<string, string> => {
  const { env, allowlist = [] } = input;
  return Rec.fromEntries(
    Arr.filter(
      definedEntries(env),
      ([name]) => Arr.contains(allowlist, name) || !isSensitiveEnvName(name),
    ),
  );
};

/** Values of sensitive variables that scrubbing removed (used for outbound redaction). */
/** @stability unstable */
const sensitiveEnvValues = (
  env: EnvRecord,
  allowlist: ReadonlyArray<string> = [],
): ReadonlyArray<string> =>
  Arr.filterMap(definedEntries(env), ([name, value]) =>
    !Arr.contains(allowlist, name) &&
    isSensitiveEnvName(name) &&
    value.length >= MIN_REDACTABLE_LENGTH
      ? Result.succeed(value)
      : Result.failVoid,
  );

/** Reads names from `HARNESS_ENV_ALLOWLIST` (comma separated) to opt variables back in. */
/** @stability unstable */
export const parseAllowlist = (raw: string | undefined): ReadonlyArray<string> =>
  raw === undefined
    ? []
    : Arr.filter(Arr.map(Str.split(",")(raw), Str.trim), (name) => name.length > 0);

const hostEnv = (): EnvRecord => process.env;

/** Host environment with sensitive variables removed, for child processes. */
/** @stability unstable */
export const scrubbedHostEnv = (
  extraAllowlist: ReadonlyArray<string> = [],
): Record<string, string> => {
  const env = hostEnv();
  return scrubEnv({
    env,
    allowlist: [...parseAllowlist(env[ALLOWLIST_VARIABLE]), ...extraAllowlist],
  });
};

/** Secret values currently present in the host environment that children must not see. */
/** @stability unstable */
export const hostSecretValues = (
  extraAllowlist: ReadonlyArray<string> = [],
): ReadonlyArray<string> => {
  const env = hostEnv();
  return sensitiveEnvValues(env, [...parseAllowlist(env[ALLOWLIST_VARIABLE]), ...extraAllowlist]);
};

const longestFirst = Order.mapInput(Order.Number, (value: string) => -value.length);

/** Redacts private key blocks, common API token shapes, and the given literal secret values. */
/** @stability unstable */
export const redactSecrets = (input: {
  readonly text: string;
  readonly secretValues: ReadonlyArray<string>;
}): string => {
  const orderedSecrets = Arr.sort(
    Arr.filter(input.secretValues, (secret) => secret.length > 0),
    longestFirst,
  );
  const withoutValues = Arr.reduce(orderedSecrets, input.text, (acc, secret) =>
    Str.replaceAll(secret, "[REDACTED]")(acc),
  );
  const withoutKeys = Str.replaceAll(PRIVATE_KEY_BLOCK, "[REDACTED PRIVATE KEY]")(withoutValues);
  return Arr.reduce(TOKEN_PATTERNS, withoutKeys, (acc, pattern) =>
    Str.replaceAll(pattern, "[REDACTED]")(acc),
  );
};
