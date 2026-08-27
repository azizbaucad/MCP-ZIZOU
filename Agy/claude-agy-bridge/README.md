# claude-agy-bridge

A production-ready **MCP (Model Context Protocol) server** that lets **Claude Code**
delegate work to the **Antigravity `agy` CLI** and receive structured responses.
Claude stays the orchestrator and final decision maker; `agy` (Gemini / Antigravity
models) acts as a secondary coding, review, and automation agent.

It is the sibling of `claude-codex-bridge` — same architecture, same tool surface —
but the backend is the account-based Antigravity CLI instead of Codex/OpenAI.

---

## Why this is different from the codex bridge

The Antigravity `agy` CLI behaves differently from `codex` in two important ways,
and this bridge is built around them:

1. **Account login, no API key.** `agy` uses your existing Antigravity / Gemini
   Google login (OAuth in `~/.gemini`). There is no API-key path.
2. **`agy -p` does not print to stdout.** Unlike `codex exec --output-last-message`,
   the Antigravity CLI persists the model's reply only to a local **SQLite
   conversation store** (`~/.gemini/antigravity-cli/conversations/<id>.db`), where
   each step is a **protobuf** blob. This bridge captures the reply by reading the
   conversation DB written during the run and decoding it with a schema-less
   protobuf wire-format scanner (it depends only on the stable wire format and the
   `steps` table shape, not on agy's internal proto schema).

---

## Tools

| Tool | Purpose |
|------|---------|
| `ask_agy` | Free-form delegation / second opinion. |
| `review_code` | Structured code review (issues, risks, recommendations). |
| `generate_patch` | Produce a unified diff only (never writes). |
| `apply_patch` | Apply a previously generated patch. |
| `compare_answers` | Reconcile two answers (agreements, differences, synthesis). |
| `run_task` | Delegate a task and return a structured execution report. |
| `implement_task` | Drive agy as a full coding agent (writes in the workspace). |
| `security_review` / `performance_review` | Focused specialized audits. |
| `consensus_review` / `multi_agent_review` | Multi-pass / multi-angle reviews. |
| `agy_usage` | Antigravity account usage & quota — backs `/usage-claude-agy`. |
| `elevenlabs_status` | Read-only ElevenLabs configuration and local voice inventory. |
| `elevenlabs_account_status` | Read-only account/quota check for the explicitly selected key file. |
| `elevenlabs_list_voices` | Read-only discovery of available ElevenLabs voice IDs and labels. |
| `elevenlabs_synthesize` | ElevenLabs MP3 synthesis into an allowlisted film folder. |
| `elevenlabs_synthesize_batch` | Finite ordered voice batch for a film sequence. |
| `elevenlabs_wait_for_assets` | Bounded, on-demand handoff check for expected voice files. |
| `browser_navigate` / `browser_act` / `browser_inspect` / `browser_screenshot` / `browser_eval` / `browser_close` / `visual_test` | Live visual testing over the system Chrome (Playwright). |

### Sandbox / permission levels (`AGY_SANDBOX`)

| Level | agy flags | Meaning |
|-------|-----------|---------|
| `read-only` | `--sandbox` | Analysis/review only — never writes or runs commands. |
| `workspace-write` *(default)* | `--dangerously-skip-permissions` | Coding agent: create/edit files and run commands in the workspace. |
| `danger-full-access` | `--dangerously-skip-permissions` | Same auto-approval, no restrictions (opt-in). |

---

## Install & build

```bash
cd C:/Users/Precision/Desktop/MCP/Agy/claude-agy-bridge
npm install      # builds automatically (prepare script); installs better-sqlite3 prebuilt
npm run build    # or rebuild manually
```

Prerequisites:
- Node.js ≥ 22
- The Antigravity CLI (`agy`) installed and **logged in** to an account.

## Register in Claude Code (user scope)

```bash
claude mcp add claude-agy-bridge --scope user \
  -e AGY_CLI_PATH=C:/Users/Precision/AppData/Local/agy/bin/agy.exe \
  -e AGY_SANDBOX=workspace-write \
  -e WORKSPACE_ROOT=C:/Users/Precision/Desktop \
  -e LOG_LEVEL=info \
  -- node C:/Users/Precision/Desktop/MCP/Agy/claude-agy-bridge/dist/server.js
```

Equivalent `~/.claude.json` entry:

```json
{
  "mcpServers": {
    "claude-agy-bridge": {
      "type": "stdio",
      "command": "node",
      "args": ["C:/Users/Precision/Desktop/MCP/Agy/claude-agy-bridge/dist/server.js"],
      "env": {
        "AGY_CLI_PATH": "C:/Users/Precision/AppData/Local/agy/bin/agy.exe",
        "AGY_SANDBOX": "workspace-write",
        "WORKSPACE_ROOT": "C:/Users/Precision/Desktop",
        "LOG_LEVEL": "info"
      }
    }
  }
}
```

## `/usage-claude-agy`

A global slash command (`~/.claude/commands/usage-claude-agy.md`) that calls the
`agy_usage` tool and prints the Antigravity **Models & Quota** panel: the active
account and plan/tier are fetched live from the Code Assist
`loadCodeAssist` endpoint (the bridge refreshes the OAuth token with your own
refresh token). The per-group **weekly / 5-hour limit bars** are rendered when the
quota endpoint returns them; see the note in *Known limitations*.

## Configuration

See [`.env.example`](./.env.example) for every variable. Real environment
variables (e.g. the `env` block in the MCP registration) always win over `.env`.

### AGY / ElevenLabs film workflow

The existing registered AGY bridge now exposes a finite ElevenLabs adapter. It
does not run a permanent watcher, scrape a browser, or fall back to an
operating-system voice. The key is read on demand from `ELEVENLABS_API_KEY` or
the local `ELEVENLABS_API_KEY_FILE` (defaulting to the user's local key-file
location) and is never returned by a tool or written to project documentation.
Use `elevenlabs_synthesize_batch` for an ordered voice lot, then call
`elevenlabs_wait_for_assets` only when that handoff needs checking; its timeout
ends the check automatically. The output root defaults to
`C:/Users/Precision/Desktop/Suivi/AI-Full-Movie`; every project path is checked
to remain below that root and existing files are never overwritten.

## How `/usage-claude-agy` gets the quota bars

The full panel (GEMINI / CLAUDE+GPT groups, weekly + 5-hour bars) comes from
`v1internal:retrieveUserQuotaSummary`, whose response is:

```
RetrieveUserQuotaSummaryResponse {
  groups: [ QuotaSummaryGroup {
    displayName, description,            // group title + "Models within this group: …"
    buckets: [ QuotaSummaryBucket {
      displayName,                       // "Weekly Limit" / "Five Hour Limit"
      remainingFraction,                 // 0..1  → "83.11% remaining" + bar
      resetTime,                         // → "Refreshes in 151h 43m"
      disabled
    } ]
  } ]
}
```

That endpoint enforces the **Antigravity** product license, so it only accepts a
token minted by **Antigravity's own OAuth client** (a gemini-cli token is rejected
with a 403 "valid license of this product"). The bridge therefore refreshes your
refresh-token with Antigravity's installed-app client, read by default from your
`agy` binary (`AGY_CLI_PATH`) — the very credentials `agy` uses for your account —
or from `AGY_OAUTH_CLIENT_ID` / `AGY_OAUTH_CLIENT_SECRET` if you set them.
`loadCodeAssist` still supplies the plan/tier name.

## Known limitations

- If Antigravity's quota RPC schema or installed-app client changes in a future
  release, update `quotaService.ts` (parsing) / re-point the client vars.
- **Reply capture** depends on agy's local conversation store and `steps` table.
  If a future agy release changes that format, update `agyConversationReader.ts`.

## License

MIT
