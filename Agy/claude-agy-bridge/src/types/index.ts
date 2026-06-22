/**
 * Shared domain types for the claude-agy-bridge.
 *
 * These types describe the contract between the tool layer (MCP-facing) and the
 * service layer (agy-facing). Keeping them here decouples the two layers and
 * gives every module a single source of truth.
 */

/** Which concrete backend ultimately served a request. */
export type BackendUsed = "agy-cli";

/**
 * agy sandbox/permission level for a call.
 *  - read-only        : agy may read but never write or run state-changing
 *                       commands. Best for analysis/review.
 *  - workspace-write  : agy may create/modify files and run commands within the
 *                       workspace. The "coding agent" mode.
 *  - danger-full-access: no restrictions and no approvals. Opt-in.
 */
export type AgySandbox = "read-only" | "workspace-write" | "danger-full-access";

/**
 * The capability surface every agy backend must implement. Tools depend on this
 * interface only (Dependency Inversion), so the concrete CLI service is fully
 * swappable.
 */
export interface AgyBackend {
  /** Human-readable name of the backend, used in logs/metadata. */
  readonly name: BackendUsed;

  /** Returns true if this backend is currently usable (CLI found, logged in…). */
  isAvailable(): Promise<boolean>;

  /**
   * Run a single completion. `system` is an optional instruction/role prompt;
   * `prompt` is the user content. Returns the raw text produced by agy.
   */
  complete(args: CompleteArgs): Promise<CompletionResult>;
}

/**
 * Reasoning effort levels for backends that expose them. Lower effort spends
 * fewer reasoning tokens (token economy); higher is more thorough.
 */
export type ReasoningEffort = "minimal" | "low" | "medium" | "high";

export interface CompleteArgs {
  /** Optional system / developer instruction. */
  system?: string;
  /** The user prompt. */
  prompt: string;
  /** Optional per-call timeout override (ms). */
  timeoutMs?: number;
  /** Optional per-call temperature override (unused by the CLI backend). */
  temperature?: number;
  /** Optional per-call model override; falls back to the configured model. */
  model?: string;
  /** Optional per-call reasoning effort (honoured by backends that support it). */
  reasoningEffort?: ReasoningEffort;
  /**
   * agy sandbox level for this call. Defaults to the configured `AGY_SANDBOX`.
   */
  sandbox?: AgySandbox;
  /** Working directory for the agy CLI. Defaults to the workspace root. */
  cwd?: string;
}

export interface CompletionResult {
  /** The raw text agy produced. */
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
  /** Optional file/line reference produced by agy. */
  location?: string;
}

/** Result of comparing two answers. */
export interface ComparisonReport {
  agreements: string[];
  differences: string[];
  missingPoints: string[];
  synthesis: string;
}
