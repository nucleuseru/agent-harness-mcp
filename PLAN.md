# Web Agent Harness Roadmap (`web-agent-harness`)

## 1. Objective & Design Constraints

Transform Web Agent Harness (`web-agent-harness`) into a high-capability, empirically tuned local coding agent harness competitive with Google Antigravity while staying fast, token-disciplined, and reliable over Gemini Web's Streamable HTTP MCP client (including ngrok tunnels).

### Non-Negotiable Constraints

- **Stack:** TypeScript 7 (`typescript: ^7.0.2`) + Effect v4 (`effect`, `@effect/platform-node`, `effect/ai`, `effect/http`, `effect/process`). Read `node_modules/effect/AGENTS.md` before writing new Effect services or layers.
- **Workspace Confinement & Shell Parity:** Every filesystem and process working-directory operation must resolve through `WorkspaceGuard` (no symlink escapes, `..` traversal, or root deletion/moves). Shell-backed tools (`bash`, `process_start`, `verify`) must close the confinement gap via protected workspace paths, child environment scrubbing, and opt-in OS sandboxing.
- **Auth:** Do **not** add bearer token authentication for now; keep origin allowlisting (`allowedOrigins`), paired with optional `--require-origin` and high-entropy `--path` capability routes for ngrok tunnels.
- **Gemini Web & MCP Compatibility:**
  - Gemini Web drops earlier text blocks when a tool returns multiple `{ type: "text" }` blocks—enforce single-text-block coalescing structurally inside `toMcpContentBlocks` for every multimodal tool alongside native `{ type: "image" }` blocks.
  - Gemini Web's client-side URL filter blocks tool arguments containing literal loopback URLs. Browser tools must accept structured `port` + `path` (and optional `host`) parameters in addition to `url`.
  - Keep Node HTTP timeouts tuned (`keepAliveTimeout >= 65_000`, `headersTimeout >= 70_000`, `requestTimeout = 0`) so ngrok does not hit `503 ERR_NGROK_3004`.
  - Run the built server (`pnpm build && node dist/index.js`) rather than `tsx watch` when connected to Gemini Web so in-memory MCP sessions are not wiped on file edits.
- **Prefix-Cache & Tool-Surface Discipline:**
  - Keep MCP `instructions` static and lean, preserve deterministic `tools/list` ordering, and set `allowSubscriptions: false` so idle `2026-07-28` keepalive streams and mid-session list notifications do not churn caches or tunnels.
  - Consolidate related operations under `action` unions to stay within a **≤ 24-tool ceiling** across Phases 1–5 (avoiding the latency and cost regressions of 30+ tool catalogs).
- **Code Style & Lint Gate:** `oxlint` enforces **max 300 lines per file**, **max 50 lines per function**, `consistent-type-imports` (no inline `import()` types), `no-explicit-any`, `no-non-null-assertion`, and `no-array-callback-reference`. Split modules proactively.
- **Task-Adherence & Low-Noise Steering:** Active task reminders and drift guards must stay silent when no `.harness/tasks.json` exists, emit terse (≤ 250 bytes) notices inside the single coalesced text block only at concrete thresholds (every N mutating calls, failed `verify`, or cross-file unverified-edit streaks), and never trigger mid-session MCP list churn.

---

## 2. Shipped Architecture & Baseline (Phases 1–5 Complete)

**Shipped:** **24** MCP tools in read-write mode (**8** in `--read-only`), **17 test suites** (**71 tests passing**), 13 reproducible eval tasks in `eval/`, zero `tsc`/`oxlint`/`oxfmt` warnings, clean `dist/index.js` bundle.

### Repo Layout

- `src/index.ts` — CLI entry point (`effect/cli`: `--cwd`, `--host`, `--port`, `--path`, `--read-only`, `--allowed-origin`, `--require-origin`, `--sandbox`, `--allow-external-browser`, `--quiet`, `--log-level`) resolving `cwd` via `Path.Path`.
- `src/shared/` — Leaf error types and utilities (`ansi.ts`, `errors.ts`) with zero domain imports.
- `src/fs/` — Pure filesystem operations with zero imports from `src/workspace/`: `ops.ts` (symlink-safe ancestor path resolution & `find` pattern validation), `mutation-ops.ts` (safe move/delete with protected-subtree checks), `protected-paths.ts` (`.git/hooks`, `.git/config`, `.harness/config.json`, `.env*`, `*.pem`/`*.key` guards), `multi-edit.ts` & `edit-matching.ts` (two-phase atomic multi-file editor with exact + whitespace-trimmed matching, byte rollback, BOM/CRLF preservation, and unified diffs).
- `src/process/` — `ProcessManager` domain (`buffer.ts`, `format.ts`, `handle.ts`, `manager.ts`, `registry.ts`): `Layer.effect` + scoped finalizer teardown, `SubscriptionRef<ProcessSnapshot>` state/waiters, indexed UTF-8 ring buffer with pending-line buffering + ANSI/CR normalization, monotonic cursors, `readyPattern`, `Effect.Semaphore(1)` capacity gating, optional `CommandSandbox` command wrapping, and stdin streaming (`closeStdin`).
- `src/workspace/` — Workspace policy, execution, context, artifacts & sandboxing: `confinement.ts` (`WorkspaceGuard` service with `Effect.runPromiseWith` context-preserving bridge), `bash.ts` (Effect `ChildProcessSpawner`-backed lossless shell execution with scrubbed env and timeout), `verify.ts` & `verify-runner.ts` (parallel read-only batch verification timed via `Effect.timed`, `affected` mode, `CommandSandbox` parity, ANSI stripping, 12 KB per-check spill, and artifact export), `env-scrub.ts` (child env scrubbing & outbound secret redaction), `file-fingerprints.ts` (`(mtimeMs, size)` staleness tracking), `output-spill.ts` (lossless `.harness/outputs/` spill with auto-pruning), `artifacts.ts` (`.harness/artifacts/` storage & validation), `config.ts` (`.harness/config.json` Effect `Schema` & CLI overrides), `sandbox.ts` & `sandbox-runtime.ts` (deny patterns & fail-closed OS sandboxing), `tasks.ts` & `tasks-schema.ts` (`.harness/tasks.json` + `.harness/progress.md`), `subtree-agents.ts` (one-time nested `AGENTS.md` injection), and `context.ts` & `skills.ts` (workspace snapshot & `.agents/skills`/`.claude/skills` index injected into MCP `instructions`).
- `src/browser/` — Scoped lazy Chromium inspection (`errors.ts`, `chromium.ts`, `guard.ts`, `route-guard.ts`, `telemetry.ts`, `format.ts`, `actions.ts`, `session.ts`, `inspect.ts`, `manager.ts`): auto-detected Chromium binary, ephemeral `BrowserContext`, redirect-safe SSRF route guard, untrusted ARIA/telemetry framing, and AI-mode ARIA snapshot/ref support.
- `src/git/` — `git_inspect` (`inspect.ts`) and isolated shadow Git checkpoints (`shadow-store.ts`, `shadow-checkpoint.ts`).
- `src/lsp/` — Lazy TypeScript 7 `tsc --lsp --stdio` + configured LSP servers and single-file `oxlint` diagnostics (`protocol.ts`, `jsonrpc-client.ts`, `oxlint.ts`, `client-session.ts`, `server-resolver.ts`, `queries.ts`, `manager.ts`, `repo-map.ts`).
- `src/mcp/` — Thin MCP protocol layer: `server.ts`, `registrations.ts`, `logging.ts`, `trajectory.ts`, `middleware/` (`tool-middleware.ts`, `output-policy.ts`, `loop-guard.ts`, `task-anchor.ts`), and `tools/` (`toolkits.ts`, `tool-layers.ts`, `agent-tool-adapter.ts`, `read-*`, `write-*`, `file-mutation-handlers.ts`, `execution-handlers.ts`, `process-*`, `browser-*`, `code-intel-*`, `workspace-*`).
- `eval/` — Local benchmark runner (`metrics.ts`, `harness-client.ts`, `tasks-core.ts`, `tasks-extra.ts`, `tasks.ts`, `runner.ts`, `ab-eval.ts`, `cli.ts`) scoring 13 tasks from `.harness/traces/*.jsonl`.
- `test/` — 17 mirrored `@effect/vitest` suites across `test/{browser,eval,lsp,mcp,process,workspace}/` plus HTTP MCP helpers in `test/helpers/mcp-test-client.ts`.

---

## 3. Phase 2.5: Reliability Fixes, MCP Middleware Spine & Shell Hardening (Complete)

**Goal:** Eliminate defects found in the Phase 1–2 code audit, establish a single MCP-boundary middleware layer inherited by all existing and future tools, and close the unsandboxed-shell security asymmetry before expanding the tool surface. **(Adds 0 new tools; total remains 17.)**

### Stage P0 — Immediate Bug Fixes & Transport Hygiene

1. **Structural Single-Text Coalescing (`src/mcp/tools/agent-tool-adapter.ts`):**
   - Move `coalesceMultimodalBlocks` directly into `toMcpContentBlocks` so `read`, `read_many`, and all Phase 3 browser tools are guaranteed to emit at most one `{ type: "text" }` block alongside native image blocks.
2. **`ProcessManager` & `ProcessOutputBuffer` Edge-Case Fixes (`src/process/`):**
   - Add a per-stream `pendingLine` accumulator so partial OS pipe chunks do not tear lines mid-token and break line-wise `readyPattern` regexes.
   - Strip ANSI SGR/OSC escape codes and collapse `\r` carriage-return progress overwrites before buffering and regex matching.
   - Store per-entry `byteLength` on `OutputEntry` and replace `Array.shift()` with an indexed ring buffer.
   - Close forked `processScope` in `watchProcessExit` on natural child exit and in `pruneExitedProcesses` to prevent scope leaks over long sessions.
   - Guard `startProcess` capacity checks + map insertion with `Effect.Semaphore(1)` to eliminate concurrent start races.
   - Default `PYTHONUNBUFFERED=1`, `NO_COLOR=1`, and `FORCE_COLOR=0` in spawned child environments, and add optional `closeStdin` (boolean) to `process_write`.
3. **MCP `2026-07-28` & Tunnel Hardening (`src/mcp/server.ts`, `src/index.ts`):**
   - Pass `allowSubscriptions: false` to `McpServer.layerHttp` to prevent idle `subscriptions/listen` keepalive streams.
   - Audit `effect@4.2.1` `McpServer.layerHttp` session/stateless options so server restarts minimize session drops.
   - Add `--require-origin` CLI flag (rejecting requests with missing `Origin` headers when enabled) and document high-entropy `--path /mcp-<32-hex>` capability paths for ngrok sessions.

### Stage P1 — MCP Middleware Spine & Core Tool Upgrades

1. **Unified Tool Middleware (`src/mcp/middleware/tool-middleware.ts`, `src/workspace/output-spill.ts`):**
   - Apply ANSI stripping, strategy-aware output caps, and lossless spill-to-disk under `.harness/outputs/<tool>-<timestamp>-<id>.log` (auto-pruned past 50 files) with actionable `read` offset/limit pointers:
     - `read_many`: **40 KB** aggregate cap across batched files.
     - `bash` & `process_read`: **16 KB** `head_tail` (30% head / 70% tail).
     - `verify`: **12 KB** per failing check with `head_tail` (preserving root-cause opening errors).
     - `grep` & `find`: **16 KB** `head`.
   - Run outbound secret redaction (scrubbing values of stripped env vars, private key headers, and common API token prefixes) before returning responses.
2. **Server-Side Doom-Loop Guard (`src/mcp/middleware/loop-guard.ts`):**
   - Track rolling `(toolName, canonicalArgs, sha256(normalizedOutput))` hashes and per-file edit streaks without an intervening passing `verify` in a `Ref`-backed `Context.Service`.
   - **Tier 1 (Observe & Steer):** At 3 identical no-progress calls within 12 calls—or 4 consecutive edits to the same file without verification—append a terse steering notice inside the coalesced text block.
   - **Tier 2 (Soft Circuit-Breaker):** At 5 identical no-progress calls (exempting polling calls like `process_read`), return a structured `ToolExecutionError` forcing a strategy change.
3. **Edit & Verify Upgrades (`src/fs/multi-edit.ts`, `src/workspace/verify.ts`):**
   - Add two-tier matching in `multi_edit`: exact unique match first, falling back to unique whitespace-trimmed line-block match.
   - Track lightweight `(mtimeMs, size)` file fingerprints on `read` / `read_many` to detect externally modified files before `edit` / `multi_edit` / `write` (capturing staleness safety without hashline's input-token anchor tax on Gemini).
   - Run read-only `verify` checks (`typecheck`, `lint`, `format:check`) in parallel when `failFast` is false, inject `AI_AGENT=1` and `NO_COLOR=1`, and add an `affected` mode (`vitest related` / `--changed`).
4. **Immediate Shell & Workspace Security (`src/workspace/confinement.ts`, `src/workspace/env-scrub.ts`):**
   - Protect sensitive in-workspace paths from writes (and optionally reads): `.git/hooks/**`, `.git/config`, `.harness/config.json`, `.env`, `.env.*`, `**/*.pem`, `**/*.key`.
   - Scrub sensitive environment variables (`*KEY*`, `*SECRET*`, `*TOKEN*`, `AWS_*`, `GITHUB_TOKEN`, `GEMINI_*`) from child environments in `bash`, `process_start`, and `verify` unless explicitly allowlisted.

### Acceptance Criteria

- `read` returning multiple text blocks coalesces to 1 text block + native image blocks.
- Chunked stdout split mid-line matches `readyPattern`; ANSI-colored output is stripped cleanly; naturally exited children close their forked scopes.
- `read_many` and `process_read` cap inline responses and spill full output to `.harness/outputs/`.
- Repeated identical failing tool calls trigger Tier 1 nudge at 3 and Tier 2 break at 5; polling `process_read` is exempt.
- Protected paths reject writes through `WorkspaceGuard`, and `bash` / `process_start` do not expose host secrets in `env`.

---

## 4. Phase 3: Browser Inspection & Verification Toolkit (Playwright) (Complete)

**Goal:** Let the agent visually inspect local web apps, interact reliably via Playwright AI-mode ARIA refs, capture token-disciplined native MCP screenshots, and surface console errors, dialog prompts, and failed network requests. **(Adds 3 consolidated tools; cumulative total: 20.)**

### Architecture

- Add `playwright-core` (`>= 1.64`, with automatic Chromium binary detection) as an optional/lazy runtime dependency so unit tests without Chromium stay fast and server startup stays instant.
- Split implementation cleanly across ≤300-line modules in `src/browser/`:
  - `src/browser/chromium.ts`, `errors.ts`, `session.ts`, `inspect.ts`, `actions.ts`, `format.ts`, `manager.ts` — `BrowserManager` Effect service (`Layer.effect` with scope finalizer teardown), lazy Chromium launch & auto-detection, isolated ephemeral `BrowserContext`, multi-tab tracking.
  - `src/browser/guard.ts` & `src/browser/route-guard.ts` — Structured `{ port, path, host }` URL builder + redirect-safe SSRF guard enforced via `context.route("**/*", ...)` (`route.fetch({ maxRedirects: 0 })` + `Location` verification across hops) against `browser.allowedHosts` (defaulting to IPv4/IPv6 loopback, `localhost`, and workspace-confined `file://`; external hosts blocked unless `--allow-external-browser` or `.harness/config.json` allows them).
  - `src/browser/telemetry.ts` — Per-page listeners capturing `console` (`error`/`warning`), uncaught `pageerror`, failed network requests (`requestfailed` and HTTP status `>= 400`), and `page.on("dialog")` auto-dismiss/queue tracking so native `alert`/`confirm`/`prompt` modals never hang calls.
- Frame ARIA snapshots and console output as untrusted page data to mitigate indirect prompt injection.

### Tools to Add (Read-Write Mode Only, or Opt-In Flag)

1. **`browser_open`**
   - Params: `port` (optional number) + `path` (optional string, defaults to `/`) + optional `host`, OR `url` (optional string); `viewport` (optional `{ width, height }`, default **`1280x720`** for optimal visual patch tokenization); `waitUntil` (optional `"load" | "domcontentloaded" | "networkidle"`); `screenshot` (optional boolean, default `true`); `saveScreenshotPath` (optional workspace path under `.harness/artifacts/` for 0-token evidence files).
   - Returns: `MultimodalResult` — single coalesced text block (title, final URL, tab count, console/network/dialog telemetry, compact `page.ariaSnapshot({ mode: "ai", depth })` YAML capped at 12 KB with spill-to-disk) + optional native `image/png` block.
2. **`browser_act`**
   - Params: `actions` (ordered array of typed steps: `click`, `fill`, `press`, `select`, `hover`, `waitForSelector`, `waitMs`, `handleDialog`, `evaluate`, `close` — interactive actions accept either Playwright AI **`ref`** via `page.getByRef(ref)` or CSS **`selector`**); `tabIndex` (optional number); `screenshot` (optional boolean, default **`false`** to avoid context bloat between steps); `saveScreenshotPath` (optional string).
   - Returns: `MultimodalResult` — action log, updated URL/tabs, new console/network/dialog events since last call, updated ARIA snapshot diff, and optional screenshot.
3. **`browser_snapshot`**
   - Params: `tabIndex` (optional number); `ref` / `selector` (optional targeted element capture); `fullPage` (optional boolean, default `false` — note in schema that full-page captures downscale tall pages); `includeAria` (optional boolean, default `true`); `clearLogs` (optional boolean, default `false`); `screenshot` (optional boolean, default `true`); `saveScreenshotPath` (optional string).
   - Returns: `MultimodalResult` — AI-mode ARIA YAML (capped at 12 KB), buffered diagnostics, and native PNG screenshot.

### Acceptance Criteria

- Local Node HTTP fixture test with an interactive button, `alert()` dialog, intentional console error, 404 asset, and 302 redirect verifies `browser_open` → `browser_act` (using `[ref=...]`) → `browser_snapshot` captures DOM updates, diagnostics, dialog handling, and valid PNG blocks.
- Both initial navigations and 302 redirects to disallowed external hosts are blocked by `context.route`.
- Disposing the layer cleanly closes all contexts and terminates Chromium.

---

## 5. Phase 4: Observability, Shadow Git Checkpoints, OS Sandboxing & Policy (Complete)

**Goal:** Make remote sessions observable locally and via OTLP, provide zero-pollution rollback checkpoints, enforce kernel-level shell confinement, and keep workspace context refreshable without restarting the server. **(Adds 3 consolidated tools; cumulative total: 23.)**

### Deliverables

1. **Structured Logging, JSONL Trajectories & Effect v4 OTLP (`src/mcp/logging.ts`)**
   - HTTP/MCP middleware logging method, path, JSON-RPC method/tool name, duration (ms), status code, session prefix, and aborted-request events to `stderr` (configurable via `--quiet` / `--log-level`).
   - Append-only local trajectory log at `.harness/traces/YYYY-MM-DD.jsonl` recording timestamp, session prefix, tool name, redacted arg digest, duration, raw/truncated byte sizes, `isError`, and doom-loop triggers.
   - Opt-in OpenTelemetry export using Effect v4's built-in `effect/observability/Otlp` (`Otlp.layerFromConfig` + scope-synced flusher) whenever `OTEL_EXPORTER_OTLP_ENDPOINT` is set—zero external OTel dependencies.
2. **Shadow Git Checkpoints & Consolidated Git Inspection (`src/git/shadow-checkpoint.ts`, `src/git/inspect.ts`)**
   - **Shadow Git Repository:** Maintain an isolated bare git store outside workspace `.git` (e.g., `~/.cache/web-agent-harness/checkpoints/<sha256-of-rootRealPath>.git`) driven via `GIT_DIR` + `GIT_WORK_TREE` with an exclude file skipping `.git/`, `node_modules/`, `.harness/outputs/`, and `.harness/traces/`. Never mutates the developer's live `.git` stash or reflog, and works even in non-git workspaces.
   - Auto-checkpoint before destructive batches (`multi_edit`, `delete_file`, `bash`) gated by a configurable repo size limit (default 5,000 files / 500 MB), and save a pre-restore snapshot so rollbacks are reversible.
   - **`git_inspect`** (read-only): `action: "status" | "diff" | "log"` with clean truncation and no shell-escaping pitfalls.
   - **`workspace_checkpoint`** (read-write): `action: "create" | "list" | "diff" | "restore"`.
3. **Unified Policy Config & Opt-In OS Sandboxing (`src/workspace/config.ts`, `src/workspace/sandbox.ts`)**
   - Expand `.harness/config.json` into one typed Effect `Schema` covering `verify`, `bash` (`deniedPatterns`, `defaultTimeoutSeconds`, `envAllowlist`), `sandbox` (`enabled`, `allowedDomains`, `denyRead`), `browser` (`allowedHosts`), `protectedPaths`, `taskAnchor` (`enabled`, `cadence`), `lsp`, and `context.extraFiles`.
   - Integrate optional `@anthropic-ai/sandbox-runtime` (`SandboxManager.wrapWithSandbox()`) behind `--sandbox` / `.harness/config.json`, enforcing `failIfUnavailable: true` and `allowUnsandboxedCommands: false` on `bash` and `process_start` (logging `getLinuxGlobPatternWarnings()` at startup). Keep regex `bash.deniedPatterns` as a fast typo guardrail.
4. **Live Workspace Context & Structured Task Store (`src/workspace/tasks.ts`, `workspace_info` + MCP Resource)**
   - Standardize durable continuity files under `.harness/` (pulled forward from Phase 5):
     - `.harness/tasks.json` — Effect `Schema`-validated plan (`{ goal, scopePaths?: string[], tasks: [{ id, title, status: "pending" | "in_progress" | "done" | "blocked", verify?: string }] }`), written atomically via `FileSystem`.
     - `.harness/progress.md` — append-only session handoff log (timestamped entries capped on read to the recent tail).
   - Expose **`workspace_info`** (tool + MCP Resource) using an `action` union to stay within the 24-tool ceiling:
     - `action: "snapshot"` (available in `--read-only` and read-write modes): returns live git status/branch, scripts, active managed processes, recent checkpoints, pending `.harness/tasks.json` items, and `.harness/progress.md` tail so long-lived or new chats resume in one call without restarting the server or churning startup `instructions`.
     - `action: "task_set" | "task_update" | "progress_append"` (read-write mode only; omitted from `ReadOnlyToolkit`): typed mutations for setting the goal/checklist, updating item statuses, and appending handoff notes without hand-editing raw JSON.
   - Support one-time nested subtree `AGENTS.md` injection when `read`/`edit` first enters a subdirectory containing its own `AGENTS.md`.
5. **In-Session Task Anchoring & Cross-File Drift Guard (`src/mcp/middleware/task-anchor.ts`, `src/mcp/middleware/loop-guard.ts`, `src/mcp/middleware/tool-middleware.ts`)**
   - **Cross-file unverified-edit tracking (`LoopGuard`):** Extend `LoopState` with `unverifiedEdits` and `editedFilesSinceVerify` across `edit`, `multi_edit`, and `write`. In addition to the existing 4-edits-to-one-file streak, emit a Tier 1 steering nudge after **6 mutating file calls across any files** with no intervening passing `verify` (resetting on a passing `verify`).
   - **Optional scope-drift notice (`LoopGuard` + `TaskAnchor`):** When `.harness/tasks.json` declares `scopePaths`, append a non-blocking `[Task scope]` notice if a mutating file tool touches a path outside those prefixes.
   - **Periodic goal recitation (`TaskAnchor` wired into `ToolMiddleware`):** Keep a `Ref`-backed counter of mutating calls since the last reminder. When `.harness/tasks.json` exists with `in_progress` or `pending` items, append a compact **≤ 250-byte `[Active task]` footer** inside the coalesced text block (a) every **8 mutating tool calls** (configurable via `.harness/config.json`) or (b) immediately after a failing `verify`. Emit nothing when no task file exists or all tasks are `done`.
   - Expose `taskAnchor.enabled` and `taskAnchor.cadence` in `.harness/config.json` (Deliverable 3) so anchoring can be tuned or toggled for A/B evals.

### Acceptance Criteria

- Shadow Git checkpoints create, diff, and restore edits without modifying `git stash list` or `git log` in the workspace repo.
- `--sandbox` blocks reads of `~/.ssh` and unauthorized egress from `bash` and fails closed when sandbox dependencies are unavailable.
- `.harness/traces/YYYY-MM-DD.jsonl` records every tool call with redacted args and byte counts; OTLP layer initializes cleanly when `OTEL_EXPORTER_OTLP_ENDPOINT` is configured.
- Calling `edit`/`write`/`multi_edit` across 6+ distinct files without a passing `verify` appends a cross-file verification nudge, and a passing `verify` resets the counter.
- With `.harness/tasks.json` populated via `workspace_info`, `ToolMiddleware` appends a ≤ 250-byte `[Active task]` footer inside the single coalesced text block on the 8th mutating call and after a failed `verify`; with no `.harness/tasks.json`, zero extra text is emitted.
- In `--read-only` mode, `workspace_info` exposes only `action: "snapshot"` and rejects task mutations.

---

## 6. Phase 5: TypeScript 7 Native LSP, Evidence Artifacts & Empirical Evals (Complete)

**Goal:** Close the loop from "tool server" to an Antigravity-class coding harness with sub-second post-edit type diagnostics, evidence artifacts, and a reproducible benchmark suite that validates every future harness change. **(Adds 1 consolidated tool; cumulative total: 24.)**

### Deliverables

1. **Lazy TypeScript 7 Native LSP & Post-Edit Diagnostics (`src/lsp/manager.ts`, `src/lsp/jsonrpc-client.ts`)**
   - Spawn `node_modules/.bin/tsc --lsp --stdio` (leveraging the installed `typescript: ^7.0.2` Go-native compiler, plus configurable servers from `.harness/config.json`) lazily inside a `Layer.scoped` `LspManager`.
   - **Automatic post-edit diagnostics:** After `edit`, `multi_edit`, or `write` modifies a supported file, send `didChange`/`didSave`, wait up to 500–800 ms (non-blocking) for `publishDiagnostics` (plus optional single-file `oxlint`), and append **only newly introduced errors/warnings** directly to the tool response.
   - Expose **`code_intel`** (read-only): consolidated tool with `action: "outline" | "definition" | "references" | "diagnostics" | "workspace_symbols" | "repo_map"`.
2. **Evidence Artifacts (`.harness/artifacts/`)**
   - Build on Phase 4's `.harness/tasks.json` and `.harness/progress.md` by standardizing `.harness/artifacts/` for saved verification reports, shadow-git diffs, and Playwright evidence PNGs, linked by relative path from task/progress entries for 0-token handoffs.
3. **Empirical Local Eval Suite (`eval/`)**
   - Maintain 10–15 reproducible local tasks running ephemeral temp workspaces against `web-agent-harness`: multi-file TypeScript refactors, failing-test fixes, Effect v4 / `oxlint` compliance, background dev-server + Playwright UI debugging, multi-step scoped feature tasks, and confinement/prompt-injection red-team probes.
   - Score every harness iteration from `.harness/traces/*.jsonl` across six metrics: **deterministic test pass rate**, **tool calls per solve**, **edit/tool retry rate**, **total MCP bytes returned**, **scope-creep rate** (edits outside declared task scope), and **unverified-stop rate** (runs ending with dirty edits and no passing `verify`).
   - Run A/B evals with `taskAnchor.enabled` on vs. off and prune any prompt, reminder, or tool abstraction that does not improve solve rate or reduce retries enough to earn its token budget.

---

## 7. Tool-Surface Budget Summary

| Stage                                           | Added Tools                                                                                                                                                 | Cumulative Count  |
| :---------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------: |
| **Phases 1–2 (Shipped)**                        | 5 read (`read`, `read_many`, `grep`, `find`, `ls`) + 5 write (`write`, `edit`, `multi_edit`, `move_file`, `delete_file`) + `verify`, `bash` + 5 `process_*` |      **17**       |
| **Phase 2.5 (Shipped)**                         | 0 (upgrades existing tools in place with middleware, loop guard, spill, fingerprints, protected paths, lossless bash/verify)                                |      **17**       |
| **Phase 3 (Playwright Browser)**                | `browser_open`, `browser_act`, `browser_snapshot`                                                                                                           | **20 (Complete)** |
| **Phase 4 (Git, Checkpoints, Context & Tasks)** | `git_inspect`, `workspace_checkpoint`, `workspace_info` _(snapshot + task/progress actions)_                                                                | **23 (Complete)** |
| **Phase 5 (TS 7 LSP & Repo Map)**               | `code_intel`                                                                                                                                                | **24 (Complete)** |

---

## 8. Delegation & Verification Protocol

Every PR or phase must follow this workflow:

1. **Read First:** Review `AGENTS.md`, `node_modules/effect/AGENTS.md`, `.oxlintrc.json`, and `test/helpers/mcp-test-client.ts`.
2. **Modular Structure:**
   - Leaf error types and utilities in `src/shared/` (zero domain imports).
   - Core domain logic in `src/fs/`, `src/process/`, `src/workspace/`, `src/browser/`, `src/git/`, or `src/lsp/` (pure Effect services/functions forming a strict acyclic DAG).
   - MCP schemas in `src/mcp/tools/*-definitions.ts`, thin handler adapters in `src/mcp/tools/*-handlers.ts`, toolkit wiring in `src/mcp/tools/toolkits.ts`, and cross-cutting guards in `src/mcp/middleware/`.
   - Every file **≤ 300 lines** and every function **≤ 50 lines**.
3. **Multimodal Output Rule:** Any tool returning images must register in `multimodalContentMappers` in `src/mcp/server.ts` and route through `toMcpContentBlocks` (guaranteeing a single coalesced text block).
4. **Tests Required:**
   - Unit tests for confinement, edge cases, and middleware (`@effect/vitest`).
   - End-to-end MCP HTTP protocol tests using `createTestApp` / `callTool` in `test/`.
5. **Definition of Done:**

```bash
pnpm format
pnpm check   # tsc --noEmit && oxlint && oxfmt --check
pnpm test    # vitest run
pnpm build   # esbuild bundle to dist/index.js
```

All four commands must pass with zero warnings/errors before committing, and the running MCP server must be restarted after `pnpm build` to verify live over Gemini Web.
