# Web Agent Harness (`web-agent-harness`) — Agent Guide

## 1. Effect v4 First

This repository uses **Effect v4** (`effect`, `@effect/platform-node`, `effect/ai`, `effect/http`, `effect/process`).

- Before writing or modifying Effect code, read `node_modules/effect/AGENTS.md` **completely** and follow its linked guides.
- For API details not covered there, inspect `node_modules/effect/src` or `node_modules/effect/dist/*.d.ts`.
- Prefer Effect-native primitives (`FileSystem`, `Path`, `Clock`, `Duration`, `Effect.timed`, `Schema`, `SubscriptionRef`, `ChildProcessSpawner`, `Context.Service`, `Layer.effect`/`Layer.scoped`) over Node built-ins (`fs`, `Buffer`, `performance.now`, raw `Promise` chains).

## 2. Architecture & Module Boundaries

Keep imports flowing in a strict acyclic DAG (`shared/` → `fs/` → `workspace/` & sibling domains → `mcp/` → `index.ts`):

- `src/index.ts` — CLI entry point (`effect/cli`) and server bootstrap.
- `src/shared/` — Leaf errors and helpers (`ansi.ts`, `errors.ts`) with zero domain imports.
- `src/fs/` — Pure filesystem operations (`ops.ts`, `mutation-ops.ts`, `multi-edit.ts`, `edit-matching.ts`, `protected-paths.ts`) with zero imports from `src/workspace/`.
- `src/process/` — Persistent process manager (`buffer.ts`, `format.ts`, `handle.ts`, `manager.ts`, `registry.ts`).
- `src/workspace/` — Workspace confinement (`confinement.ts`), execution (`bash.ts`, `verify.ts`, `verify-runner.ts`), context/skills (`context.ts`, `skills.ts`), security & spill (`env-scrub.ts`, `file-fingerprints.ts`, `output-spill.ts`), and upcoming policy/sandbox modules (`config.ts`, `sandbox.ts`).
- Future domain peers: `src/browser/` (Phase 3), `src/git/` (Phase 4), `src/lsp/` (Phase 5).
- `src/mcp/` — Thin MCP transport layer: `server.ts`, `middleware/` (`loop-guard.ts`, `tool-middleware.ts`), and `tools/` (`toolkits.ts`, `agent-tool-adapter.ts`, `*-definitions.ts`, `*-handlers.ts`).
- `test/` — Mirrored `@effect/vitest` suites (`test/{mcp,process,workspace}/`) plus end-to-end HTTP MCP helpers in `test/helpers/mcp-test-client.ts`.

## 3. Non-Negotiable Code & Lint Rules

- **`oxlint` structural caps:** Keep every file **≤ 300 lines** and every function **≤ 50 lines**. Split modules proactively rather than disabling rules.
- **Type & lint strictness:** `consistent-type-imports` (no inline `import()` types), no `any`, no non-null assertions (`!`), no array callback references (`no-array-callback-reference`), zero `@effect/language-service` warnings or errors.
- **Tool-surface discipline:** Consolidate related operations under `action` unions rather than adding fragmented tools.

## 4. Security & Gemini Web Compatibility

- **Workspace confinement:** Every filesystem path and child-process `cwd` must resolve through `WorkspaceGuard.resolveContainedPath`. Never allow symlink escapes, `..` traversal, or workspace-root deletion/moves.
- **Auth:** Do **not** add bearer token authentication unless explicitly requested; rely on `allowedOrigins`, paired with `--require-origin` and high-entropy `--path /mcp-<32-hex>` capability paths in tunnel mode (e.g. ngrok).
- **Gemini Web single-text-block rule:** Gemini Web drops earlier text blocks when an MCP tool returns multiple `{ type: "text" }` blocks. Always coalesce all text into a **single** `{ type: "text" }` block alongside any native `{ type: "image" }` blocks, and register multimodal tools in `multimodalContentMappers` in `src/mcp/server.ts`.
- **Gemini Web loopback filter:** Client-side URL filtering blocks tool arguments containing literal loopback URLs. Browser tools must accept structured `port` + `path` (and optional `host`) parameters in addition to `url`.
- **Long-lived tunnel stability:** Keep Node HTTP timeouts tuned (`keepAliveTimeout >= 65_000`, `headersTimeout >= 70_000`, `requestTimeout = 0`) and run the built bundle (`pnpm build && node dist/index.js`) rather than `tsx watch` when connected to Gemini Web so in-memory sessions survive file edits.

## 5. Verification & Definition of Done

Run all four commands and verify zero errors and zero warnings before finishing a task:

```bash
pnpm format        # oxfmt --write
pnpm check         # tsc --noEmit && oxlint && oxfmt --check
pnpm test          # vitest run
pnpm build         # esbuild bundle to dist/index.js
```

After `pnpm build`, restart any running MCP server before testing live over Gemini Web.
