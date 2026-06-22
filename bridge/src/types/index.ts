/**
 * Shared domain types for the claude-codex-bridge.
 *
 * These types describe the contract between the tool layer (MCP-facing) and the
 * service layer (Codex/OpenAI-facing). Keeping them here decouples the two
 * layers and gives every module a single source of truth.
 */

/** Which concrete backend ultimately served a request. */
export type BackendUsed = "openai" | "codex-cli" | "claude-cli" | "agy-cli";

/**
 * Codex CLI sandbox/permission level for a call.
 *  - read-only        : Codex may read but never write or run state-changing
 *                       commands. Best for analysis/review.
 *  - workspace-write  : Codex may create/modify files and run commands within
 *                       the workspace (network off). The "coding agent" mode.
 *  - danger-full-access: no sandbox and no approvals — full disk/network. Opt-in.
 */
export type CodexSandbox = "read-only" | "workspace-write" | "danger-full-access";

/**
 * The agy and Claude CLI backends share the exact same sandbox levels and
 * capability surface as the Codex backend, so they reuse these contracts via
 * aliases (keeps the multi-backend router fully interchangeable).
 */
export type AgySandbox = CodexSandbox;
export type AgyBackend = CodexBackend;

/**
 * The capability surface every Codex backend must implement. Tools depend on
 * this interface only (Dependency Inversion), so the OpenAI service and the
 * Codex CLI service are fully interchangeable.
 */
export interface CodexBackend {
  /** Human-readable name of the backend, used in logs/metadata. */
  readonly name: BackendUsed;

  /** Returns true if this backend is currently usable (key present, CLI found…). */
  isAvailable(): Promise<boolean>;

  /**
   * Run a single completion. `system` is an optional instruction/role prompt;
   * `prompt` is the user content. Returns the raw text produced by Codex.
   */
  complete(args: CompleteArgs): Promise<CompletionResult>;
}

/**
 * Reasoning effort levels for backends that expose them (currently Codex via
 * `-c model_reasoning_effort=…`). Lower effort spends fewer reasoning tokens.
 */
export type ReasoningEffort = "minimal" | "low" | "medium" | "high";

export interface CompleteArgs {
  /** Optional system / developer instruction. */
  system?: string;
  /** The user prompt. */
  prompt: string;
  /** Optional per-call timeout override (ms). */
  timeoutMs?: number;
  /** Optional per-call temperature override. */
  temperature?: number;
  /**
   * Optional per-call model override. Chosen by the intelligent router to match
   * the task tier (cheap model for light work). Falls back to the backend's
   * globally configured model when unset.
   */
  model?: string;
  /**
   * Optional per-call reasoning effort. The router lowers this for light tasks
   * (token economy) and raises it for heavy ones. Honoured by the Codex backend;
   * ignored by backends without a reasoning-effort knob.
   */
  reasoningEffort?: ReasoningEffort;
  /**
   * Codex CLI sandbox level for this call. Ignored by the OpenAI backend (which
   * cannot touch the filesystem). Defaults to the configured `CODEX_SANDBOX`.
   */
  sandbox?: CodexSandbox;
  /** Working directory for the Codex CLI. Defaults to the workspace root. */
  cwd?: string;
}

export interface CompletionResult {
  /** The raw text Codex produced. */
  text: string;
  /** Which backend produced it. */
  backend: BackendUsed;
  /** Model identifier when known. */
  model?: string;
  /** Token usage when the backend reports it. */
  usage?: TokenUsage;
  /** Wall-clock duration of the call in milliseconds. */
  durationMs: number;
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

/** A single file's content gathered for review/patch tools. */
export interface FileContent {
  /** Path as requested by the caller (relative or absolute). */
  requestedPath: string;
  /** Resolved absolute path within the workspace sandbox. */
  absolutePath: string;
  /** UTF-8 contents (possibly truncated — see `truncated`). */
  content: string;
  /** True if the file was truncated to respect `maxFileBytes`. */
  truncated: boolean;
  /** Original size in bytes. */
  byteLength: number;
}

/** Structured review payload returned by review-style tools. */
export interface ReviewReport {
  summary: string;
  issues: ReviewFinding[];
  risks: ReviewFinding[];
  recommendations: string[];
}

export interface ReviewFinding {
  /** Short title of the finding. */
  title: string;
  /** Detailed explanation. */
  detail: string;
  /** Optional severity classification. */
  severity?: "low" | "medium" | "high" | "critical";
  /** Optional file/line reference produced by Codex. */
  location?: string;
}

/** Result of comparing two answers. */
export interface ComparisonReport {
  agreements: string[];
  differences: string[];
  missingPoints: string[];
  synthesis: string;
}
