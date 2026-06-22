/**
 * Centralized, validated configuration.
 *
 * All environment access happens here exactly once at startup so the rest of
 * the codebase depends on a single strongly-typed, immutable `config` object
 * (Dependency Inversion — modules depend on the abstraction, not on
 * `process.env`). Invalid configuration fails fast with a clear message.
 */

import { config as loadDotenv } from "dotenv";
import { z } from "zod";
import path from "node:path";
import os from "node:os";

/**
 * Load variables from a `.env` file into `process.env` BEFORE any configuration
 * is read. This must run at import time, ahead of `loadConfig()`.
 *
 * Resolution order:
 *  1. `DOTENV_CONFIG_PATH` if set (explicit override).
 *  2. `.env` in the current working directory (the common case).
 *
 * `override: false` (dotenv default) means real environment variables always
 * win over the file — so secrets injected by the Claude Code MCP launcher's
 * `env` block take precedence over a local `.env`.
 */
loadDotenv(
  process.env.DOTENV_CONFIG_PATH
    ? { path: process.env.DOTENV_CONFIG_PATH }
    : undefined,
);

/**
 * Coerce a possibly-undefined string env var into a bounded integer.
 */
const intFromEnv = (fallback: number, min = 0) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? fallback : Number(v)))
    .pipe(z.number().int().min(min));

const floatFromEnv = (fallback: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? fallback : Number(v)))
    .pipe(z.number().min(min).max(max));

/** Coerce a possibly-undefined string env var into a boolean (1/true/yes/on). */
const boolFromEnv = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((v) =>
      v === undefined || v.trim() === ""
        ? fallback
        : /^(1|true|yes|on)$/i.test(v.trim()),
    )
    .pipe(z.boolean());

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === "" ? undefined : v.trim()));

/**
 * The backend the bridge uses to reach Codex.
 */
export const BackendMode = z.enum(["auto", "openai", "cli"]);
export type BackendMode = z.infer<typeof BackendMode>;

export const LogLevel = z.enum(["debug", "info", "warn", "error", "silent"]);
export type LogLevel = z.infer<typeof LogLevel>;

/** Codex CLI default sandbox level. */
export const CodexSandbox = z.enum([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
export type CodexSandbox = z.infer<typeof CodexSandbox>;

/**
 * Reasoning effort levels accepted by `codex exec -c model_reasoning_effort=…`.
 * Lower effort = fewer reasoning tokens (more economical); higher = more
 * thorough. Left unset means "use the Codex CLI's own configured default".
 */
export const CodexReasoningEffort = z.enum([
  "minimal",
  "low",
  "medium",
  "high",
]);
export type CodexReasoningEffort = z.infer<typeof CodexReasoningEffort>;

/** agy CLI sandbox / permission level. */
export const AgySandbox = z.enum([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
export type AgySandbox = z.infer<typeof AgySandbox>;

/** The set of agents the unified `bridge` MCP can route to. */
export const AgentTarget = z.enum(["claude", "codex", "agy"]);
export type AgentTarget = z.infer<typeof AgentTarget>;

/**
 * Schema describing the full runtime configuration.
 */
const EnvSchema = z.object({
  // OpenAI
  openaiApiKey: optionalString,
  openaiBaseUrl: optionalString,
  openaiOrg: optionalString,
  openaiProject: optionalString,
  openaiModel: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== "" ? v.trim() : "gpt-5-codex")),
  openaiTemperature: floatFromEnv(0.2, 0, 2),
  openaiMaxOutputTokens: intFromEnv(8192, 1),

  // Codex CLI
  codexCliPath: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== "" ? v.trim() : "codex")),
  codexCliExtraArgs: z
    .string()
    .optional()
    .transform((v) =>
      v && v.trim() !== "" ? v.trim().split(/\s+/g) : ([] as string[]),
    ),
  // Explicit model passed to `codex exec --model <…>`. When unset, Codex falls
  // back to whatever is configured in `~/.codex/config.toml` (its prior, silent
  // behaviour). Setting this is the ONLY way the CLI backend honours a chosen
  // model — `OPENAI_MODEL` alone only ever affected the OpenAI API backend.
  // NOTE: with ChatGPT-account auth, codex-only variants (e.g. `*-codex`) are
  // rejected; use a general model such as `gpt-5.5`.
  codexCliModel: optionalString,
  // Optional per-tier Codex model overrides (see claudeModelLight/Heavy).
  codexModelLight: optionalString,
  codexModelHeavy: optionalString,
  // Reasoning effort for the CLI backend (`-c model_reasoning_effort=<…>`).
  // Unset → use the Codex CLI default. `medium` balances quality and token cost.
  codexReasoningEffort: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== "" ? v.trim() : undefined))
    .pipe(CodexReasoningEffort.optional()),

  // Claude CLI backend (`claude -p`).
  claudeCliPath: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== "" ? v.trim() : "claude")),
  claudeModel: optionalString,
  // Optional per-tier model overrides (token economy). When unset, the auto
  // router falls back to the single `claudeModel`/`codexCliModel`/`agyModel`
  // above — so behaviour is unchanged unless the user opts in. `*Light` is used
  // for cheap/quick work, `*Heavy` for complex implementation/refactor work.
  claudeModelLight: optionalString,
  claudeModelHeavy: optionalString,
  claudeCliExtraArgs: z
    .string()
    .optional()
    .transform((v) =>
      v && v.trim() !== "" ? v.trim().split(/\s+/g) : ([] as string[]),
    ),

  // agy (Antigravity) CLI backend (`agy -p`, reply scraped from its SQLite store).
  agyCliPath: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== "" ? v.trim() : "agy")),
  agyModel: optionalString,
  // Optional per-tier agy model overrides (see claudeModelLight/Heavy).
  agyModelLight: optionalString,
  agyModelHeavy: optionalString,
  agyCliExtraArgs: z
    .string()
    .optional()
    .transform((v) =>
      v && v.trim() !== "" ? v.trim().split(/\s+/g) : ([] as string[]),
    ),
  agySandbox: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== "" ? v.trim() : "workspace-write"))
    .pipe(AgySandbox),
  agyConversationsDir: z
    .string()
    .optional()
    .transform((v) =>
      path.resolve(
        v && v.trim() !== ""
          ? v.trim()
          : path.join(os.homedir(), ".gemini", "antigravity-cli", "conversations"),
      ),
    ),
  captureGraceMs: intFromEnv(8_000, 0),

  // Unified bridge routing + quota alerting.
  // Comma-separated list of agents this host may route to (default all three).
  bridgeTargets: z
    .string()
    .optional()
    .transform((v) =>
      (v && v.trim() !== "" ? v : "claude,codex,agy")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter((s): s is AgentTarget =>
          (["claude", "codex", "agy"] as string[]).includes(s),
        ),
    ),
  // Alert thresholds (percent of quota used) — hourly (e.g. AGY 5-hour limit)
  // and weekly. When crossed mid-session the orchestrator asks continue/stop.
  bridgeHourlyAlertPct: floatFromEnv(20, 0, 100),
  bridgeWeeklyAlertPct: floatFromEnv(3, 0, 100),
  // Intelligent routing economy. When on (default), tools given `target:"auto"`
  // classify the request (light/standard/heavy) and pick the cheapest capable
  // agent + model + reasoning effort, with automatic rate-limit failover to the
  // next reachable agent. Turn off to force callers to always name a target.
  bridgeAutoRoute: boolFromEnv(true),
  // Preferred agent order for AUTO-routed *light/standard* tasks (cheapest-first
  // is the intent). Heavy tasks invert toward the strongest coding agent. Only
  // agents also present in BRIDGE_TARGETS are ever used. Default favours codex
  // then agy then claude (claude usually being the orchestrator host itself).
  bridgeAutoOrder: z
    .string()
    .optional()
    .transform((v) =>
      (v && v.trim() !== "" ? v : "codex,agy,claude")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter((s): s is AgentTarget =>
          (["claude", "codex", "agy"] as string[]).includes(s),
        ),
    ),
  // Default sandbox level for Codex CLI calls. `workspace-write` lets Codex act
  // as a full coding agent (create/edit files, run commands in the workspace).
  codexSandbox: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== "" ? v.trim() : "workspace-write"))
    .pipe(CodexSandbox),

  // Backend selection
  backend: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== "" ? v.trim() : "auto"))
    .pipe(BackendMode),

  // Security / limits
  workspaceRoot: z
    .string()
    .optional()
    .transform((v) =>
      path.resolve(v && v.trim() !== "" ? v.trim() : process.cwd()),
    ),
  maxPromptChars: intFromEnv(200_000, 1),
  maxFileBytes: intFromEnv(1_048_576, 1),
  maxFilesPerCall: intFromEnv(50, 1),
  requestTimeoutMs: intFromEnv(120_000, 1_000),
  // Long-running agentic tools (implement_task, generate_patch, run_task) drive
  // Codex as a full coding agent and can legitimately take several minutes — far
  // longer than a quick Q&A or review. They use this larger budget instead of
  // `requestTimeoutMs`, so a real implementation is never killed mid-edit (the
  // 120s flat timeout was the root cause of "Codex CLI timed out after 120000ms"
  // on genuine refactors). NOTE: the MCP *client* (e.g. Claude Code) may impose
  // its own tool-call timeout — raise that too (e.g. MCP_TOOL_TIMEOUT) if needed.
  agentTimeoutMs: intFromEnv(600_000, 1_000),

  // Browser automation (Playwright over the system Chrome). Lets the bridge run
  // live visual tests — navigate, click, inspect rendered layout, screenshot —
  // so a "open /studio, toggle the block, confirm zero gap" check can be done
  // by the MCP itself instead of relying on an external browser agent.
  browserHeadless: boolFromEnv(false),
  // Playwright launch channel. "chrome" drives the installed Google Chrome (no
  // separate chromium download); "msedge" / "" (bundled) are also valid.
  browserChannel: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== "" ? v.trim() : "chrome")),
  // Explicit Chrome/Chromium executable; overrides channel when set.
  browserExecutablePath: optionalString,
  // Default per-action timeout (navigation, waits, clicks).
  browserTimeoutMs: intFromEnv(30_000, 100),
  // Default viewport.
  browserViewportWidth: intFromEnv(1536, 200),
  browserViewportHeight: intFromEnv(864, 200),
  // Where screenshots are written. Defaults (when empty) to
  // `<workspaceRoot>/.codex-bridge/screenshots`, resolved in the browser service.
  browserScreenshotDir: optionalString,

  // Logging
  logLevel: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== "" ? v.trim() : "info"))
    .pipe(LogLevel),
});

export type Config = z.infer<typeof EnvSchema>;

/**
 * Parse `process.env` into a validated config object. Throws a descriptive
 * error if anything is malformed.
 */
function loadConfig(): Config {
  const parsed = EnvSchema.safeParse({
    openaiApiKey: process.env.OPENAI_API_KEY,
    openaiBaseUrl: process.env.OPENAI_BASE_URL,
    openaiOrg: process.env.OPENAI_ORG,
    openaiProject: process.env.OPENAI_PROJECT,
    openaiModel: process.env.OPENAI_MODEL,
    openaiTemperature: process.env.OPENAI_TEMPERATURE,
    openaiMaxOutputTokens: process.env.OPENAI_MAX_OUTPUT_TOKENS,
    codexCliPath: process.env.CODEX_CLI_PATH,
    codexCliExtraArgs: process.env.CODEX_CLI_EXTRA_ARGS,
    codexCliModel: process.env.CODEX_CLI_MODEL,
    codexModelLight: process.env.CODEX_MODEL_LIGHT,
    codexModelHeavy: process.env.CODEX_MODEL_HEAVY,
    codexReasoningEffort: process.env.CODEX_REASONING_EFFORT,
    claudeCliPath: process.env.CLAUDE_CLI_PATH,
    claudeModel: process.env.CLAUDE_MODEL,
    claudeModelLight: process.env.CLAUDE_MODEL_LIGHT,
    claudeModelHeavy: process.env.CLAUDE_MODEL_HEAVY,
    claudeCliExtraArgs: process.env.CLAUDE_CLI_EXTRA_ARGS,
    agyCliPath: process.env.AGY_CLI_PATH,
    agyModel: process.env.AGY_MODEL,
    agyModelLight: process.env.AGY_MODEL_LIGHT,
    agyModelHeavy: process.env.AGY_MODEL_HEAVY,
    agyCliExtraArgs: process.env.AGY_CLI_EXTRA_ARGS,
    agySandbox: process.env.AGY_SANDBOX,
    agyConversationsDir: process.env.AGY_CONVERSATIONS_DIR,
    captureGraceMs: process.env.CAPTURE_GRACE_MS,
    bridgeTargets: process.env.BRIDGE_TARGETS,
    bridgeHourlyAlertPct: process.env.BRIDGE_HOURLY_ALERT_PCT,
    bridgeWeeklyAlertPct: process.env.BRIDGE_WEEKLY_ALERT_PCT,
    bridgeAutoRoute: process.env.BRIDGE_AUTO_ROUTE,
    bridgeAutoOrder: process.env.BRIDGE_AUTO_ORDER,
    codexSandbox: process.env.CODEX_SANDBOX,
    backend: process.env.BACKEND,
    workspaceRoot: process.env.WORKSPACE_ROOT,
    maxPromptChars: process.env.MAX_PROMPT_CHARS,
    maxFileBytes: process.env.MAX_FILE_BYTES,
    maxFilesPerCall: process.env.MAX_FILES_PER_CALL,
    requestTimeoutMs: process.env.REQUEST_TIMEOUT_MS,
    agentTimeoutMs: process.env.AGENT_TIMEOUT_MS,
    browserHeadless: process.env.BROWSER_HEADLESS,
    browserChannel: process.env.BROWSER_CHANNEL,
    browserExecutablePath: process.env.BROWSER_EXECUTABLE_PATH,
    browserTimeoutMs: process.env.BROWSER_TIMEOUT_MS,
    browserViewportWidth: process.env.BROWSER_VIEWPORT_WIDTH,
    browserViewportHeight: process.env.BROWSER_VIEWPORT_HEIGHT,
    browserScreenshotDir: process.env.BROWSER_SCREENSHOT_DIR,
    logLevel: process.env.LOG_LEVEL,
  });

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }

  return Object.freeze(parsed.data);
}

/** The singleton, validated, immutable configuration object. */
export const config: Config = loadConfig();

/** True when an OpenAI API key is configured. */
export const hasOpenAi = (): boolean => Boolean(config.openaiApiKey);
