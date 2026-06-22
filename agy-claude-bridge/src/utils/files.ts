/**
 * Safe file access for tools that read source files.
 *
 * Security model:
 *  - Every requested path is resolved and must live inside `workspaceRoot`
 *    (or a caller-supplied workspace that is itself inside the root). This
 *    prevents path-traversal (`../../etc/passwd`) and absolute-path escapes.
 *  - A maximum number of files per call and a maximum byte size per file are
 *    enforced to bound memory/cost.
 *  - Symlinks are resolved with `realpath` so a symlink cannot point outside
 *    the sandbox.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../config/env.js";
import { SandboxError, BridgeValidationError } from "./errors.js";
import type { FileContent } from "../types/index.js";
import { logger } from "./logger.js";

/**
 * Resolve `workspace` (if supplied) against the configured root and ensure it
 * stays inside the sandbox. Returns the effective sandbox root for this call.
 */
export function resolveWorkspace(workspace?: string): string {
  const root = config.workspaceRoot;
  if (!workspace || workspace.trim() === "") return root;

  const resolved = path.resolve(root, workspace);
  if (!isInside(root, resolved)) {
    throw new SandboxError(
      `workspace "${workspace}" resolves outside the allowed root (${root}).`,
    );
  }
  return resolved;
}

/** True if `child` is `parent` or nested within it. */
function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve a single requested path inside the sandbox, following symlinks, and
 * verify the final real path is still inside the sandbox root.
 */
async function resolveSafe(sandboxRoot: string, requested: string): Promise<string> {
  const candidate = path.resolve(sandboxRoot, requested);
  if (!isInside(config.workspaceRoot, candidate)) {
    throw new SandboxError(
      `path "${requested}" is outside the workspace sandbox.`,
    );
  }

  // realpath defeats symlink escapes; for not-yet-existing paths it throws,
  // which is fine because read tools only operate on existing files.
  let real: string;
  try {
    real = await fs.realpath(candidate);
  } catch {
    throw new SandboxError(`path "${requested}" does not exist or is unreadable.`);
  }
  if (!isInside(config.workspaceRoot, real)) {
    throw new SandboxError(
      `path "${requested}" resolves (via symlink) outside the sandbox.`,
    );
  }
  return real;
}

/**
 * Read a list of files safely. Enforces the per-call file count limit and the
 * per-file byte limit, truncating oversized files rather than refusing them so
 * Codex still gets useful context.
 */
export async function readFilesSafe(
  files: readonly string[],
  workspace?: string,
): Promise<FileContent[]> {
  if (files.length === 0) {
    throw new BridgeValidationError("At least one file path is required.");
  }
  if (files.length > config.maxFilesPerCall) {
    throw new BridgeValidationError(
      `Too many files: ${files.length} requested, limit is ${config.maxFilesPerCall}.`,
    );
  }

  const sandboxRoot = resolveWorkspace(workspace);
  const results: FileContent[] = [];

  for (const requested of files) {
    const abs = await resolveSafe(sandboxRoot, requested);
    const stat = await fs.stat(abs);
    if (!stat.isFile()) {
      throw new SandboxError(`path "${requested}" is not a regular file.`);
    }

    const truncated = stat.size > config.maxFileBytes;
    const buf = await fs.readFile(abs);
    const slice = truncated ? buf.subarray(0, config.maxFileBytes) : buf;

    results.push({
      requestedPath: requested,
      absolutePath: abs,
      content: slice.toString("utf8"),
      truncated,
      byteLength: stat.size,
    });

    if (truncated) {
      logger.warn("File truncated to respect maxFileBytes", {
        path: requested,
        byteLength: stat.size,
        limit: config.maxFileBytes,
      });
    }
  }

  return results;
}

/**
 * Render gathered files into a single fenced code block transcript suitable for
 * embedding in a prompt to Codex.
 */
export function renderFilesForPrompt(files: readonly FileContent[]): string {
  return files
    .map((f) => {
      const header = `===== FILE: ${f.requestedPath}${
        f.truncated ? " (truncated)" : ""
      } =====`;
      const lang = guessLanguage(f.requestedPath);
      return `${header}\n\`\`\`${lang}\n${f.content}\n\`\`\``;
    })
    .join("\n\n");
}

/** Best-effort language hint for fenced code blocks. */
function guessLanguage(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase().replace(/^\./, "");
  const map: Record<string, string> = {
    ts: "ts",
    tsx: "tsx",
    js: "js",
    jsx: "jsx",
    mjs: "js",
    cjs: "js",
    py: "python",
    go: "go",
    rs: "rust",
    java: "java",
    rb: "ruby",
    php: "php",
    cs: "csharp",
    cpp: "cpp",
    c: "c",
    h: "c",
    json: "json",
    yml: "yaml",
    yaml: "yaml",
    md: "markdown",
    sh: "bash",
    sql: "sql",
  };
  return map[ext] ?? "";
}
