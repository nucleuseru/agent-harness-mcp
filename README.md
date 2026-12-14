# agent-harness-mcp

Streamable HTTP [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server providing a secure, workspace-confined coding harness for AI agents — with an interactive terminal UI, automatic `cloudflared` quick tunneling, and Gemini Web compatibility.

## Features

- **Minimal 5-tool surface**: `read`, `write`, `edit`, `bash`, and `batch` (sequential or parallel).
- **Strict workspace confinement**: Every file path and command `cwd` is resolved inside the configured workspace root, blocking symlink escapes, `..` traversal, protected-path writes, and root deletion/moves.
- **Interactive TUI**: Live tool-call timeline, active tool spinners, session/edit/command stats, one-key URL copy (`c`), and automatic port fallback when the preferred port is busy.
- **Built-in quick tunneling**: Automatically starts a `cloudflared` quick tunnel in TUI mode (disable with `--no-tunnel`).
- **Optional fail-closed OS sandboxing**: Pass `--sandbox` to enforce OS-level command isolation via `@anthropic-ai/sandbox-runtime`.
- **Environment scrubbing & lossless output spill**: Sensitive environment variables are scrubbed from child processes, and oversized tool outputs spill losslessly to `.harness/outputs/`.
- **Gemini Web ready**: Coalesces text blocks alongside native image blocks and tunes HTTP keep-alive timeouts for long-lived tunnel sessions.

## Requirements

- **Node.js** `>= 22.0.0`
- Optional: [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) on your `PATH` for automatic quick tunnels in TUI mode
- Optional: `@anthropic-ai/sandbox-runtime` installed if using `--sandbox`

## Installation

```bash
# Global install via npm
npm install -g agent-harness-mcp

# Global install via pnpm
pnpm add -g agent-harness-mcp

# Or run directly without installing
npx agent-harness-mcp
```

## Quick Start

Start the server in the current directory with the interactive TUI and automatic quick tunnel:

```bash
agent-harness-mcp
```

### Common Usage Examples

```bash
# Confine tools to a specific directory
agent-harness-mcp --cwd /path/to/repo

# Read-only mode (exposes only `read` and `batch`)
agent-harness-mcp --read-only

# Headless mode (no TUI, structured logs to stderr)
agent-harness-mcp --no-tui --port 3000

# Use ngrok instead of cloudflared for the TUI quick tunnel
agent-harness-mcp --tunnel ngrok

# Hardened tunnel mode with high-entropy path and strict Origin checks
agent-harness-mcp --path "/mcp-$(openssl rand -hex 16)" --require-origin

# Enable fail-closed OS command sandboxing
agent-harness-mcp --sandbox
```

### Interactive TUI Shortcuts

| Key       | Action                                                    |
| --------- | --------------------------------------------------------- |
| `↑` / `↓` | Scroll activity timeline                                  |
| `c`       | Copy active MCP URL (tunnel URL if ready, else local URL) |
| `l`       | Clear activity feed                                       |
| `q`       | Quit                                                      |

## CLI Flags

| Flag                        | Alias | Default                     | Description                                                                                  |
| --------------------------- | ----- | --------------------------- | -------------------------------------------------------------------------------------------- |
| `--cwd <path>`              | `-C`  | `.`                         | Workspace root directory to confine tools to                                                 |
| `--port <number>`           | `-p`  | random available port       | HTTP port to listen on (defaults to a random available port; falls back if in use)           |
| `--host <ip>`               | `-H`  | `127.0.0.1`                 | Host interface to bind to                                                                    |
| `--path <path>`             |       | `/`                         | Streamable HTTP MCP endpoint path (must start with `/`)                                      |
| `--read-only`               | `-r`  | `false`                     | Expose only read-only tools (`read`, `batch`)                                                |
| `--allowed-origin <origin>` |       | `https://gemini.google.com` | Allowed browser `Origin` header (repeatable)                                                 |
| `--require-origin`          |       | `false`                     | Reject HTTP requests without an `Origin` header                                              |
| `--sandbox`                 |       | `false`                     | Enable fail-closed OS command sandboxing via `@anthropic-ai/sandbox-runtime`                 |
| `--quiet`                   | `-q`  | `false`                     | Suppress info/debug logs (errors only to stderr)                                             |
| `--log-level <level>`       |       | `info`                      | Minimum stderr log level (`all`, `trace`, `debug`, `info`, `warn`, `error`, `fatal`, `none`) |
| `--no-tui`                  |       | `false`                     | Disable the interactive TUI and emit structured logs to stderr                               |
| `--tunnel <provider>`       |       | `cloudflared`               | Quick tunnel provider in TUI mode (`cloudflared`, `ngrok`, or `none`)                        |
| `--no-tunnel`               |       | `false`                     | Disable automatic quick tunneling in TUI mode (alias for `--tunnel none`)                    |
| `--version`                 | `-v`  |                             | Show version information                                                                     |
| `--help`                    | `-h`  |                             | Show help information                                                                        |

## Tools

| Tool    | Read-Only Mode | Description                                                                     |
| ------- | -------------- | ------------------------------------------------------------------------------- |
| `read`  | Yes            | Read text files (with line ranges), directories, or images inside the workspace |
| `write` | No             | Create or overwrite files inside the workspace                                  |
| `edit`  | No             | Apply targeted search-and-replace edits to existing files                       |
| `bash`  | No             | Execute shell commands confined to the workspace with timeout and env scrubbing |
| `batch` | Yes            | Execute multiple tool calls sequentially or in parallel in a single round-trip  |

A `GET /health` endpoint is also served for liveness checks.

## Security Model

- **Workspace confinement**: All paths are canonicalized against the workspace root; symlinks pointing outside the workspace and `..` traversals are rejected.
- **Protected paths**: Sensitive paths (such as `.git/hooks`, `.git/config`, `.env*`, private keys) are blocked from writes.
- **Origin enforcement**: Browser requests are validated against `--allowed-origin`. When exposing the server through a tunnel, pair `--require-origin` with a high-entropy `--path /mcp-<32-hex>`.
- **Fail-closed sandbox**: With `--sandbox`, commands fail closed if `@anthropic-ai/sandbox-runtime` is unavailable or fails to initialize.

## Development

```bash
pnpm install
pnpm format        # Format with oxfmt
pnpm check         # Typecheck (tsc), lint (oxlint), and format check
pnpm test          # Run Vitest test suite
pnpm build         # Bundle CLI to dist/index.js
```

## License

[MIT](./LICENSE)
