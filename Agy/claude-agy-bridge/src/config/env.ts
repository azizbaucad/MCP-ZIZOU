/**
 * Centralized, validated configuration for claude-agy-bridge.
 *
 * All environment access happens here exactly once at startup so the rest of
 * the codebase depends on a single strongly-typed, immutable `config` object.
 * Invalid configuration fails fast with a clear message.
 *
 * Unlike the codex bridge, the ONLY backend is the Antigravity `agy` CLI driven
 * through the user's existing account login (Google OAuth in ~/.gemini). There
 * is no API-key path: the bridge spawns `agy -p` and captures the model's reply
 * from agy's local SQLite conversation store (agy does not print to stdout).
 */

import { config as loadDotenv } from "dotenv";
import { z } from "zod";
import path from "node:path";
import os from "node:os";

loadDotenv(
  process.env.DOTENV_CONFIG_PATH
    ? { path: process.env.DOTENV_CONFIG_PATH }
    : undefined,
);

const intFromEnv = (fallback: number, min = 0) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? fallback : Number(v)))
    .pipe(z.number().int().min(min));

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

export const LogLevel = z.enum(["debug", "info", "warn", "error", "silent"]);
export type LogLevel = z.infer<typeof LogLevel>;

/**
 * agy sandbox / permission level for a call.
 *  - read-only        : run with `--sandbox` (terminal restrictions). Analysis
 *                       and review only — agy must not write or run commands.
 *  - workspace-write   : auto-approve tool permissions so agy can create/edit
 *                       files and run commands in the workspace (coding agent).
 *  - danger-full-access: same auto-approval, no restrictions (opt-in).
 */
export const AgySandbox = z.enum([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
export type AgySandbox = z.infer<typeof AgySandbox>;

const EnvSchema = z.object({
  // ── agy CLI ───────────────────────────────────────────────────────────────
  // Path/name of the Antigravity CLI executable. Defaults to "agy" on PATH.
  agyCliPath: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== "" ? v.trim() : "agy")),
  // Extra args inserted before the prompt (e.g. "--model gemini-3-pro").
  agyCliExtraArgs: z
    .string()
    .optional()
    .transform((v) =>
      v && v.trim() !== "" ? v.trim().split(/\s+/g) : ([] as string[]),
    ),
  // Optional explicit model label for the session (passed via `--model`).
  agyModel: optionalString,
  // Optional per-tier model overrides (token economy). Unset → fall back to
  // `agyModel`, so behaviour is unchanged unless the user opts in.
  agyModelLight: optionalString,
  agyModelHeavy: optionalString,
  // Default sandbox level for agy calls.
  agySandbox: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== "" ? v.trim() : "workspace-write"))
    .pipe(AgySandbox),
  // Directory where agy stores per-conversation SQLite databases. The model's
  // reply is scraped from here because `agy -p` does not emit it to stdout.
  agyConversationsDir: z
    .string()
    .optional()
    .transform((v) =>
      path.resolve(
        v && v.trim() !== ""
          ? v.trim()
          : path.join(
              os.homedir(),
              ".gemini",
              "antigravity-cli",
              "conversations",
            ),
      ),
    ),

  // ── Account / quota (loadCodeAssist) ───────────────────────────────────────
  // OAuth credential file agy/gemini refresh. Used by the usage tool to mint a
  // fresh access token and call the Code Assist quota endpoint.
  geminiOauthCredsPath: z
    .string()
    .optional()
    .transform((v) =>
      path.resolve(
        v && v.trim() !== ""
          ? v.trim()
          : path.join(os.homedir(), ".gemini", "oauth_creds.json"),
      ),
    ),
  // Active account email (display only). Falls back to google_accounts.json.
  agyAccountEmail: optionalString,
  // Code Assist quota endpoint base.
  cloudcodeBaseUrl: z
    .string()
    .optional()
    .transform((v) =>
      v && v.trim() !== ""
        ? v.trim()
        : "https://daily-cloudcode-pa.googleapis.com",
    ),

  // ── Security / limits ──────────────────────────────────────────────────────
  workspaceRoot: z
    .string()
    .optional()
    .transform((v) =>
      path.resolve(v && v.trim() !== "" ? v.trim() : process.cwd()),
    ),
  maxPromptChars: intFromEnv(200_000, 1),
  maxFileBytes: intFromEnv(1_048_576, 1),
  maxFilesPerCall: intFromEnv(50, 1),
  // Quick calls (ask_agy, reviews, compare).
  requestTimeoutMs: intFromEnv(300_000, 1_000),
  // Long agentic calls (implement_task, generate_patch, run_task). agy print
  // mode can legitimately take several minutes on a real refactor.
  agentTimeoutMs: intFromEnv(900_000, 1_000),
  // How many times implement_task auto-retries when it detects a no-op/interim
  // exit (agy paused early or produced no git changes). Retrying on the bridge
  // side keeps the work with agy and saves Claude a whole tool round-trip — the
  // token-economy win. 0 disables auto-retry.
  agentAutoRetries: intFromEnv(1, 0),
  // Extra grace (ms) added on top of the agy run before the bridge gives up
  // waiting for the conversation DB to be written.
  captureGraceMs: intFromEnv(8_000, 0),

  // ── ElevenLabs voice generation (explicit, opt-in) ───────────────────────
  // The API key is intentionally optional. Status/inventory remains useful
  // without it; synthesis returns a typed NO_BACKEND result instead of using
  // an operating-system voice.
  elevenLabsApiKey: optionalString,
  elevenLabsApiKeyFile: z
    .string()
    .optional()
    .transform((v) =>
      path.resolve(
        v && v.trim() !== ""
          ? v.trim()
          : path.join(os.homedir(), "Desktop", "ElevenlabsKey", "ElevenLabsKey.txt"),
      ),
    ),
  elevenLabsApiBaseUrl: z
    .string()
    .optional()
    .transform((v) =>
      v && v.trim() !== "" ? v.trim().replace(/\/$/, "") : "https://api.elevenlabs.io/v1",
    ),
  elevenLabsOutputRoot: z
    .string()
    .optional()
    .transform((v) =>
      path.resolve(
        v && v.trim() !== ""
          ? v.trim()
          : path.join(os.homedir(), "Desktop", "Suivi", "AI-Full-Movie"),
      ),
    ),
  elevenLabsModelId: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== "" ? v.trim() : "eleven_multilingual_v2")),
  elevenLabsRequestTimeoutMs: intFromEnv(120_000, 1_000),

  // ── Browser automation (Playwright over system Chrome) ─────────────────────
  browserHeadless: boolFromEnv(false),
  browserChannel: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== "" ? v.trim() : "chrome")),
  browserExecutablePath: optionalString,
  browserTimeoutMs: intFromEnv(30_000, 100),
  browserViewportWidth: intFromEnv(1536, 200),
  browserViewportHeight: intFromEnv(864, 200),
  browserScreenshotDir: optionalString,

  // ── Logging ────────────────────────────────────────────────────────────────
  logLevel: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== "" ? v.trim() : "info"))
    .pipe(LogLevel),
});

export type Config = z.infer<typeof EnvSchema>;

function loadConfig(): Config {
  const parsed = EnvSchema.safeParse({
    agyCliPath: process.env.AGY_CLI_PATH,
    agyCliExtraArgs: process.env.AGY_CLI_EXTRA_ARGS,
    agyModel: process.env.AGY_MODEL,
    agyModelLight: process.env.AGY_MODEL_LIGHT,
    agyModelHeavy: process.env.AGY_MODEL_HEAVY,
    agySandbox: process.env.AGY_SANDBOX,
    agyConversationsDir: process.env.AGY_CONVERSATIONS_DIR,
    geminiOauthCredsPath: process.env.GEMINI_OAUTH_CREDS_PATH,
    agyAccountEmail: process.env.AGY_ACCOUNT_EMAIL,
    cloudcodeBaseUrl: process.env.CLOUDCODE_BASE_URL,
    workspaceRoot: process.env.WORKSPACE_ROOT,
    maxPromptChars: process.env.MAX_PROMPT_CHARS,
    maxFileBytes: process.env.MAX_FILE_BYTES,
    maxFilesPerCall: process.env.MAX_FILES_PER_CALL,
    requestTimeoutMs: process.env.REQUEST_TIMEOUT_MS,
    agentTimeoutMs: process.env.AGENT_TIMEOUT_MS,
    agentAutoRetries: process.env.AGENT_AUTO_RETRIES,
    captureGraceMs: process.env.CAPTURE_GRACE_MS,
    elevenLabsApiKey: process.env.ELEVENLABS_API_KEY,
    elevenLabsApiKeyFile: process.env.ELEVENLABS_API_KEY_FILE,
    elevenLabsApiBaseUrl: process.env.ELEVENLABS_API_BASE_URL,
    elevenLabsOutputRoot: process.env.ELEVENLABS_OUTPUT_ROOT,
    elevenLabsModelId: process.env.ELEVENLABS_MODEL_ID,
    elevenLabsRequestTimeoutMs: process.env.ELEVENLABS_REQUEST_TIMEOUT_MS,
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
