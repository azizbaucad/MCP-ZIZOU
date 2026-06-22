# claude-codex-bridge

A production-ready **MCP (Model Context Protocol) server** that lets **Claude Code** delegate tasks to **Codex (OpenAI)** and receive **structured responses**.

```
┌──────────────┐   MCP (stdio)   ┌─────────────────────┐   Responses API / CLI   ┌────────┐
│  Claude Code │ ───────────────▶│ claude-codex-bridge │ ───────────────────────▶│ Codex  │
│ (orchestrator)│◀───────────────│   (this server)     │◀────────────────────────│ (OpenAI)│
└──────────────┘  structured     └─────────────────────┘   raw / structured      └────────┘
```

- **Claude Code** is the primary orchestrator and **final decision maker**.
- **The bridge** exposes typed MCP tools and talks to Codex on Claude's behalf.
- **Codex** is a secondary coding/review agent. **It never writes to your repository** — it only returns text (answers, reviews, or unified diffs). Claude decides whether to apply anything.

---

## Features

### Core tools

| Tool | Purpose |
| --- | --- |
| `ask_codex` | Send a free-form prompt to Codex, get the raw response (read-only). |
| `review_code` | Read files and get a structured review (summary, issues, risks, recommendations). |
| `generate_patch` | Get a unified `git diff` for a task — **never modifies files**. |
| `apply_patch` | **Apply** a unified diff to the workspace via `git apply` (with dry-run + sandbox checks). |
| `implement_task` | **Write-enabled** delegation: Codex edits files and runs commands in the workspace (sandbox `workspace-write`). Returns a summary + git diff. |
| `compare_answers` | Compare Claude's vs Codex's answer (agreements, differences, missing points, synthesis). |
| `run_task` | Delegate an open-ended task; get a structured execution report (result + notes, read-only). |

### Bonus / specialized audits

| Tool | Purpose |
| --- | --- |
| `security_review` | Security-focused audit (injection, authz, secrets, OWASP/CWE mapping). |
| `performance_review` | Performance-focused audit (complexity, N+1, allocations, I/O). |
| `consensus_review` | A simulated panel of expert reviewers reconciled into one consensus verdict + confidence. |
| `multi_agent_review` | Runs correctness/security/performance/maintainability reviews **in parallel** and aggregates them. |

### Backends

- **OpenAI Responses API** (primary) — uses a GPT-5 Codex-capable model (`OPENAI_MODEL`, default `gpt-5-codex`).
- **Codex CLI** (fallback) — runs `codex exec "<prompt>"` with timeout protection.
- **`BACKEND=auto`** (default): prefer OpenAI when a key is set; if a call fails at runtime, **automatically fall back** to the Codex CLI when available.

### Write capability & sandbox levels

Codex runs through the CLI with a configurable sandbox so the bridge can do
everything a coding agent does — not just read:

| Level | What Codex may do | Used by |
| --- | --- | --- |
| `read-only` | read files only; never write or run state-changing commands | `ask_codex`, `run_task`, `generate_patch`, and all review tools |
| `workspace-write` *(default)* | create/edit files and run commands **inside the workspace** | `implement_task` |
| `danger-full-access` | no sandbox — full disk/network, no approval prompts | opt-in via `implement_task` `sandbox` arg or `CODEX_SANDBOX` |

The two write paths:
- **`implement_task`** — Codex implements directly (edits files, can run tests).
- **`generate_patch` → `apply_patch`** — Codex proposes a diff, Claude reviews,
  then applies it. `apply_patch` always dry-runs (`git apply --check`) first and
  sandbox-validates every path before writing.

Claude remains the orchestrator and decides *when* to invoke the write tools.

### Security & robustness

- **Workspace sandbox** — file-reading tools are restricted to `WORKSPACE_ROOT`; path traversal and symlink escapes are rejected.
- **Prompt size limits** (`MAX_PROMPT_CHARS`), **per-file byte limits** (`MAX_FILE_BYTES`), and **per-call file count limits** (`MAX_FILES_PER_CALL`).
- **Per-request timeouts** (`REQUEST_TIMEOUT_MS`) for both backends; the CLI child process is killed on timeout.
- **No shell interpolation** — the Codex CLI is spawned with an argument array, so prompt contents can't inject shell commands.
- **Structured JSON logs to stderr** (stdout is reserved for the MCP protocol).
- **Typed error hierarchy** with machine-readable codes; tools return `isError` results instead of crashing.

---

## Requirements

- **Node.js 22+**
- One usable backend:
  - an `OPENAI_API_KEY`, **or**
  - the `codex` CLI on your `PATH`.

---

## Installation

```bash
# from the project directory
npm install
npm run build
npm start
```

Configure the environment:

```bash
cp .env.example .env
# then edit .env and set OPENAI_API_KEY (and/or install the codex CLI)
```

> The server auto-loads a `.env` file (via `dotenv`) from the current working
> directory at startup. Set `DOTENV_CONFIG_PATH` to point at a `.env` elsewhere.
> **Real environment variables always win over the file**, so secrets injected
> by the Claude Code MCP launcher's `env` block override anything in `.env`.

### Scripts

| Script | Action |
| --- | --- |
| `npm run build` | Compile TypeScript to `dist/`. |
| `npm start` | Run the compiled server (`dist/server.js`). |
| `npm run dev` | Run from source via `ts-node`. |
| `npm run typecheck` | Type-check without emitting. |
| `npm run clean` | Remove `dist/`. |

---

## Deployment: Codex CLI via ChatGPT (no API key)

This is the configured local setup. It uses the `codex` CLI signed in with a
**ChatGPT Plus account** — **no `OPENAI_API_KEY` and no per-token API billing.**

1. Install and log in to the Codex CLI (once):
   ```bash
   npm i -g @openai/codex
   codex login          # sign in with your ChatGPT account
   codex --version
   ```
2. In `.env`, leave `OPENAI_API_KEY` empty and set `BACKEND=cli`.
3. Build and register with Claude Code (native, no Docker — the container can't
   reach the host's ChatGPT login):
   ```bash
   npm run build
   claude mcp add claude-codex-bridge \
     -e BACKEND=cli \
     -e WORKSPACE_ROOT=C:/path/to/your/repo \
     -e CODEX_CLI_PATH=C:/Users/<you>/AppData/Roaming/npm/codex.cmd \
     -- node C:/abs/path/to/claude-codex-bridge/dist/server.js
   ```
   `claude mcp list` should show `√ Connected`.

Notes:
- The bridge invokes `codex exec` with `--sandbox read-only` and delivers the
  prompt over **stdin** (no shell-arg injection / length limits). Codex never
  writes to your repo.
- On Windows, `codex` is an npm shim (`codex.cmd`); set `CODEX_CLI_PATH` to its
  full path (or rely on `PATH`). The service spawns it through a shell on
  Windows automatically.
- First call has a cold start (~10–15s).

---

## Docker

Build the image and run the server in a container. Because the server speaks
MCP over **stdio**, it is launched per-session with `docker run -i` (there is no
network port).

```bash
# Build
docker build -t claude-codex-bridge:latest .

# Run a one-off interactive session (Ctrl-C to exit). Secrets via --env-file.
docker run -i --rm \
  --env-file .env \
  -v "$(pwd)":/workspace:ro \
  -e WORKSPACE_ROOT=/workspace \
  claude-codex-bridge:latest
```

Or with Compose:

```bash
docker compose build
docker compose run --rm claude-codex-bridge
```

### Claude Code MCP configuration (Docker)

```json
{
  "mcpServers": {
    "claude-codex-bridge": {
      "command": "docker",
      "args": [
        "run", "-i", "--rm",
        "--env-file", "/abs/path/to/claude-codex-bridge/.env",
        "-v", "/abs/path/to/your/repo:/workspace:ro",
        "-e", "WORKSPACE_ROOT=/workspace",
        "claude-codex-bridge:latest"
      ]
    }
  }
}
```

- The image runs as the non-root `node` user.
- Mount the repository you want the file-reading tools to access at `/workspace`
  (read-only is fine — Codex never writes to the repo) and point
  `WORKSPACE_ROOT` at it.
- Keep secrets in `.env` (passed via `--env-file`); they are **not** baked into
  the image.

---

## Claude Code MCP configuration

Add the server to your Claude Code MCP config (e.g. `~/.claude.json` or the
project `.mcp.json`):

```json
{
  "mcpServers": {
    "claude-codex-bridge": {
      "command": "node",
      "args": ["dist/server.js"],
      "env": {
        "OPENAI_API_KEY": "sk-...",
        "OPENAI_MODEL": "gpt-5-codex",
        "BACKEND": "auto",
        "WORKSPACE_ROOT": "${workspaceFolder}",
        "LOG_LEVEL": "info"
      }
    }
  }
}
```

Use an **absolute path** to `dist/server.js` if Claude Code launches the server
from a different working directory, e.g.:

```json
{
  "mcpServers": {
    "claude-codex-bridge": {
      "command": "node",
      "args": ["/abs/path/to/claude-codex-bridge/dist/server.js"],
      "env": { "OPENAI_API_KEY": "sk-..." }
    }
  }
}
```

You can also register it via the CLI:

```bash
claude mcp add claude-codex-bridge -- node /abs/path/to/claude-codex-bridge/dist/server.js
```

---

## Configuration reference

All variables are optional except that you need **at least one backend**. See
[`.env.example`](./.env.example) for the annotated list.

| Variable | Default | Description |
| --- | --- | --- |
| `OPENAI_API_KEY` | — | OpenAI key. If absent, falls back to the Codex CLI. |
| `OPENAI_BASE_URL` | — | Override base URL (Azure/proxy). |
| `OPENAI_ORG` / `OPENAI_PROJECT` | — | Optional routing. |
| `OPENAI_MODEL` | `gpt-5-codex` | Codex-capable model. |
| `OPENAI_TEMPERATURE` | `0.2` | Sampling temperature. |
| `OPENAI_MAX_OUTPUT_TOKENS` | `8192` | Max output tokens. |
| `CODEX_CLI_PATH` | `codex` | Codex executable name/path. |
| `CODEX_CLI_EXTRA_ARGS` | — | Extra args before the prompt. |
| `BACKEND` | `auto` | `auto` \| `openai` \| `cli`. |
| `WORKSPACE_ROOT` | `cwd` | Sandbox root for file reads. |
| `MAX_PROMPT_CHARS` | `200000` | Prompt size cap. |
| `MAX_FILE_BYTES` | `1048576` | Per-file read cap (truncates). |
| `MAX_FILES_PER_CALL` | `50` | Per-call file count cap. |
| `REQUEST_TIMEOUT_MS` | `120000` | Per-request timeout. |
| `LOG_LEVEL` | `info` | `debug`\|`info`\|`warn`\|`error`\|`silent`. |
| `DOTENV_CONFIG_PATH` | `.env` (cwd) | Path to the `.env` file to auto-load. |

---

## Tool reference

### `ask_codex`
```jsonc
// input
{ "prompt": "Explain this stack trace ...", "workspace": "src" }
// output
{ "response": "...", "backend": "openai", "model": "gpt-5-codex", "durationMs": 1234 }
```

### `review_code`
```jsonc
// input
{ "files": ["src/auth.ts", "src/jwt.ts"], "question": "Review this implementation" }
// output
{
  "summary": "...",
  "issues": [{ "title": "...", "detail": "...", "severity": "high", "location": "src/auth.ts:42" }],
  "risks": [ ... ],
  "recommendations": ["..."],
  "backend": "openai"
}
```

### `generate_patch`
```jsonc
// input
{ "task": "Add JWT authentication", "files": ["src/server.ts"] }
// output
{ "patch": "diff --git a/src/server.ts b/src/server.ts\n...", "backend": "openai", "truncatedFiles": [] }
```

### `compare_answers`
```jsonc
// input
{ "claudeAnswer": "...", "codexAnswer": "...", "context": "optional problem statement" }
// output
{ "agreements": [], "differences": [], "missingPoints": [], "synthesis": "...", "backend": "openai" }
```

### `run_task`
```jsonc
// input
{ "task": "Draft an OpenAPI spec for the users endpoint" }
// output
{ "result": "...", "notes": ["assumption: ...", "follow-up: ..."], "backend": "openai" }
```

### `security_review` / `performance_review`
Same shape as `review_code`, with a fixed audit lens.

### `consensus_review`
```jsonc
// input
{ "files": ["src/api.ts"], "question": "Is this production-ready?", "reviewers": ["a security engineer", "an SRE"] }
// output
{ "verdict": "approve-with-changes", "confidence": 0.72, "consensusPoints": [], "dissent": [], "recommendations": [], "backend": "openai" }
```

### `multi_agent_review`
```jsonc
// input
{ "files": ["src/api.ts"], "agents": ["security", "performance"] }
// output
{ "agentReports": [{ "agent": "security", "ok": true, "summary": "...", "issues": [], "risks": [], "recommendations": [] }], "combinedRecommendations": [], "totalIssues": 3, "backend": "openai" }
```

---

## Architecture

```
src/
├── server.ts                 # MCP server bootstrap + stdio transport + lifecycle
├── config/
│   └── env.ts                # validated, immutable configuration (Zod)
├── services/
│   ├── openaiService.ts      # OpenAI Responses API backend (CodexBackend)
│   ├── codexCliService.ts    # Codex CLI backend (CodexBackend)
│   └── codexProvider.ts      # backend selection + auto-fallback
├── tools/
│   ├── index.ts              # tool registry
│   ├── shared.ts             # result envelope, prompt limits, error wrapping
│   ├── reviewEngine.ts       # shared structured-review logic
│   ├── askCodex.ts
│   ├── reviewCode.ts
│   ├── generatePatch.ts
│   ├── compareAnswers.ts
│   ├── runTask.ts
│   ├── focusedReviews.ts     # security_review, performance_review
│   ├── consensusReview.ts
│   └── multiAgentReview.ts
├── utils/
│   ├── errors.ts             # typed errors + withTimeout
│   ├── files.ts              # sandboxed file reads
│   ├── json.ts               # robust JSON extraction from model output
│   └── logger.ts             # stderr JSON logging
└── types/
    └── index.ts              # shared domain types + CodexBackend interface
```

**Design principles**

- **SOLID** — tools depend on the `CodexBackend` abstraction (DIP); each tool/service has one job (SRP); new backends/tools slot in without touching existing code (OCP).
- **Strong typing** — strict TypeScript + Zod schemas validate every tool input/output.
- **Graceful degradation** — if Codex returns non-JSON for a structured tool, the bridge falls back to a prose summary rather than failing.

---

## Troubleshooting

- **"No backend available"** — set `OPENAI_API_KEY` or install the `codex` CLI and ensure it's on `PATH` (verify with `codex --version`).
- **Tool returns `[SANDBOX] ...`** — the requested file path is outside `WORKSPACE_ROOT`. Set `WORKSPACE_ROOT` to your repo root.
- **Timeouts** — increase `REQUEST_TIMEOUT_MS` for large reviews.
- **Garbled output / protocol errors** — ensure nothing writes to stdout; this server only logs to stderr.

---

## License

MIT
