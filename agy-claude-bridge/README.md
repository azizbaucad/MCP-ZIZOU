# agy-claude-bridge

`agy-claude-bridge` is a reverse MCP bridge that lets **Agy** delegate work to
**Claude** through the Claude Code CLI.

Agy is the calling agent and orchestrator. This MCP server exposes tools to Agy,
then executes delegated work by running:

```bash
claude -p --output-format json
```

Claude is the executor. This bridge does not use the OpenAI Responses API or a
Codex backend.

## Tools

The primary free-form tool is `ask_claude`, which sends a prompt to Claude and
returns Claude's response.

`implement_task` is the write path: it delegates an implementation task to
Claude, allowing Claude to edit files and run commands according to the selected
permission level.

Other review, patch, comparison, and audit tools use the same Claude CLI backend.

## Backend

The only backend for this reverse bridge is the Claude Code CLI.

Relevant environment variables are documented in [`.env.example`](./.env.example):

- `BACKEND=cli`
- `CLAUDE_CLI_PATH`
- `CLAUDE_MODEL`
- `CLAUDE_CLI_EXTRA_ARGS`
- `CODEX_SANDBOX`
- `WORKSPACE_ROOT`
- `REQUEST_TIMEOUT_MS`
- `AGENT_TIMEOUT_MS`
- `MAX_PROMPT_CHARS`
- `LOG_LEVEL`

`CODEX_SANDBOX` maps to Claude CLI permissions:

| Value | Claude CLI permission mode |
| --- | --- |
| `read-only` | default Claude permissions |
| `workspace-write` | `--permission-mode bypassPermissions` |
| `danger-full-access` | `--dangerously-skip-permissions` |

## Requirements

- Node.js 22+
- Claude Code CLI installed and authenticated

On Windows, the Claude CLI is usually available as an npm shim. On this machine:

```text
C:/Users/Precision/AppData/Roaming/npm/claude.cmd
```

## Build

```bash
npm install
npm run build
```

## Register With Agy

Add the MCP server to `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "agy-claude-bridge": {
      "command": "node",
      "args": [
        "C:/Users/Precision/Desktop/MCP/agy-claude-bridge/dist/server.js"
      ],
      "env": {
        "BACKEND": "cli",
        "CLAUDE_CLI_PATH": "C:/Users/Precision/AppData/Roaming/npm/claude.cmd",
        "WORKSPACE_ROOT": "C:/Users/Precision/Desktop/MCP",
        "LOG_LEVEL": "info"
      }
    }
  }
}
```

Use a different `WORKSPACE_ROOT` when delegating work for another repository.

## Configuration

Copy `.env.example` to `.env` if you prefer file-based configuration:

```bash
cp .env.example .env
```

Real environment variables supplied by the MCP launcher override values from
`.env`.

## Troubleshooting

- If calls fail because Claude cannot be found, set `CLAUDE_CLI_PATH` to the
  full path of the `claude` executable.
- If delegated tasks time out, increase `REQUEST_TIMEOUT_MS` for quick tools or
  `AGENT_TIMEOUT_MS` for longer agentic tools.
- If workspace-relative operations fail, set `WORKSPACE_ROOT` to the target
  repository root.
