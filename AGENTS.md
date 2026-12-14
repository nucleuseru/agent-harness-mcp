# Agent Harness MCP (`agent-harness-mcp`) — Agent Guide

## 1. Effect v4 First

This repository uses **Effect v4** (`effect`, `@effect/platform-node`, `effect/ai`, `effect/http`, `effect/process`).

- Before writing or modifying Effect code, read `node_modules/effect/AGENTS.md` **completely** and follow its linked guides.
- For API details not covered there, inspect `node_modules/effect/src` or `node_modules/effect/dist/*.d.ts`.
- Prefer Effect-native primitives (`FileSystem`, `Path`, `Clock`, `Duration`, `Effect.timed`, `Schema`, `SubscriptionRef`, `ChildProcessSpawner`, `Context.Service`, `Layer.effect`/`Layer.scoped`) over Node built-ins (`fs`, `Buffer`, `performance.now`, raw `Promise` chains).

## 2. Architecture & Module Boundaries

Keep imports flowing in a strict acyclic DAG (`shared/` → `fs/` → `workspace/` & sibling domains → `mcp/` → `index.ts`):

- `src/index.ts` — CLI entry point (`effect/cli`), TUI bootstrap, and server startup.
- `src/shared/` — Leaf errors and helpers (`ansi.ts`, `errors.ts`) with zero domain imports.
- `src/fs/` — Pure filesystem operations (`ops.ts`, `protected-paths.ts`) with zero imports from `src/workspace/`.
- `src/workspace/` — Workspace confinement (`confinement.ts`), execution (`bash.ts`), context/skills (`context.ts`, `skills.ts`), security & spill (`env-scrub.ts`, `output-spill.ts`), and OS sandbox (`sandbox.ts`, `sandbox-runtime.ts`).
- `src/tui/` — Live interactive TUI, automatic port fallback, and `cloudflared` quick tunneling (`ansi.ts`, `port.ts`, `render.ts`, `runner.ts`, `state.ts`, `tunnel.ts`).
- `src/mcp/` — Thin MCP transport layer: `server.ts`, `events.ts`, `logging.ts`, `middleware/` (`output-policy.ts`, `tool-middleware.ts`), and `tools/` (`shared.ts`, `fs.ts`, `batch.ts`, `index.ts`).
- `test/` — Mirrored `@effect/vitest` suites (`test/{mcp,tui,workspace}/`) plus end-to-end HTTP MCP helpers in `test/helpers/mcp-test-client.ts`.

## 3. Code & Lint Rules

- **`oxlint` structural caps:** Keep files **≤ 500 lines**, functions **≤ 80 lines**, and file dependencies **≤ 15**.
- **Type & lint strictness:** `consistent-type-imports` (no inline `import()` types), no `any`, no non-null assertions (`!`), no array callback references (`no-array-callback-reference`), zero `@effect/language-service` warnings or errors.
- **Tool-surface discipline:** Keep the tool surface ultra-minimal (`read`, `write`, `edit`, `bash`, `batch`).

## 4. Security & Gemini Web Compatibility

- **Workspace confinement:** Every filesystem path and child-process `cwd` must resolve through `WorkspaceGuard.resolveContainedPath`. Never allow symlink escapes, `..` traversal, protected-path writes, or workspace-root deletion/moves.
- **Auth:** Do **not** add bearer token authentication unless explicitly requested; rely on `allowedOrigins`, paired with `--require-origin` and high-entropy `--path /mcp-<32-hex>` capability paths in tunnel mode.
- **Gemini Web single-text-block rule:** Gemini Web drops earlier text blocks when an MCP tool returns multiple `{ type: "text" }` blocks. Always coalesce all text into a **single** `{ type: "text" }` block alongside any native `{ type: "image" }` blocks, and register multimodal tools in `CONTENT_MAPPERS` in `src/mcp/server.ts`.
- **Long-lived tunnel stability:** Keep Node HTTP timeouts tuned (`keepAliveTimeout >= 65_000`, `headersTimeout >= 70_000`, `requestTimeout = 0`) and run the built bundle (`pnpm build && node dist/index.js`) or restart `pnpm start` when connected to Gemini Web so in-memory sessions survive file edits.

## 5. Verification & Definition of Done

Run all four commands and verify zero errors and zero warnings before finishing a task:

```bash
pnpm format        # oxfmt --write
pnpm check         # tsc --noEmit && oxlint && oxfmt --check
pnpm test          # vitest run
pnpm build         # esbuild bundle to dist/index.js
```

After `pnpm build`, restart any running MCP server before testing live over Gemini Web.
