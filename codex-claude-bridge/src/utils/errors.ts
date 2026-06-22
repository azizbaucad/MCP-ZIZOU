/**
 * Typed error hierarchy + helpers.
 *
 * Using dedicated error classes lets the tool layer distinguish "the caller
 * sent bad input" (BridgeValidationError) from "a backend blew up"
 * (BackendError) and produce honest, structured MCP error responses.
 */

export class BridgeError extends Error {
  /** Machine-readable code for clients/logs. */
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/** The request violated an input constraint (size, sandbox, missing field…). */
export class BridgeValidationError extends BridgeError {
  constructor(message: string) {
    super("VALIDATION", message);
  }
}

/** A path escaped the workspace sandbox or could not be read safely. */
export class SandboxError extends BridgeError {
  constructor(message: string) {
    super("SANDBOX", message);
  }
}

/** A backend (OpenAI or Codex CLI) failed. */
export class BackendError extends BridgeError {
  constructor(message: string) {
    super("BACKEND", message);
  }
}

/** No usable backend is configured / available. */
export class NoBackendError extends BridgeError {
  constructor(message: string) {
    super("NO_BACKEND", message);
  }
}

/** A backend call exceeded its timeout. */
export class TimeoutError extends BridgeError {
  constructor(message: string) {
    super("TIMEOUT", message);
  }
}

/** The browser automation layer (Playwright) failed. */
export class BrowserError extends BridgeError {
  constructor(message: string) {
    super("BROWSER", message);
  }
}

/** Normalize an unknown thrown value into a readable message. */
export function toMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/**
 * Run a promise with a hard timeout. Rejects with TimeoutError if the deadline
 * passes first. `onTimeout` lets callers clean up (e.g. kill a child process).
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  onTimeout?: () => void,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new TimeoutError(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
