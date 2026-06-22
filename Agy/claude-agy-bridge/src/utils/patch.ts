/**
 * Unified-diff parsing, sandbox validation, and application via `git apply`.
 *
 * `git apply` is used because it applies a unified diff reliably (fuzz-free,
 * with a built-in `--check` dry run) and works even outside a git repository —
 * it just edits the files on disk. We never shell out: git is spawned with an
 * argument array, and the patch travels through a temp file, so patch contents
 * cannot inject anything.
 *
 * Security: before touching disk we extract every path the diff references and
 * verify each one stays inside the workspace sandbox, mirroring the file-read
 * restrictions in `files.ts`.
 */

import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { config } from "../config/env.js";
import { SandboxError } from "./errors.js";

const IS_WINDOWS = process.platform === "win32";

/** Strip a leading `a/` or `b/` prefix (git's default `-p1` behaviour). */
function stripPrefix(p: string): string | undefined {
  const cleaned = p.replace(/\t.*$/, "").trim();
  if (cleaned === "/dev/null" || cleaned === "") return undefined;
  return cleaned.replace(/^[ab]\//, "");
}

/**
 * Extract every file path referenced by a unified diff (both pre- and
 * post-image paths), so they can be sandbox-checked. Returns repo-relative
 * paths with the `a/`|`b/` prefix removed.
 */
export function extractPatchTargets(patch: string): string[] {
  const set = new Set<string>();
  for (const line of patch.split(/\r?\n/)) {
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^diff --git a\/(.+?) b\/(.+)$/))) {
      set.add(m[1]!);
      set.add(m[2]!);
    } else if ((m = line.match(/^\+\+\+ (.+)$/))) {
      const s = stripPrefix(m[1]!);
      if (s) set.add(s);
    } else if ((m = line.match(/^--- (.+)$/))) {
      const s = stripPrefix(m[1]!);
      if (s) set.add(s);
    } else if ((m = line.match(/^rename (?:from|to) (.+)$/))) {
      const s = stripPrefix(m[1]!);
      if (s) set.add(s);
    }
  }
  return [...set];
}

/**
 * Ensure every target path resolves to a location inside the sandbox root.
 * Throws SandboxError on the first violation.
 */
export function validateTargetsInSandbox(
  sandboxRoot: string,
  targets: readonly string[],
): void {
  for (const t of targets) {
    const abs = path.resolve(sandboxRoot, t);
    const rel = path.relative(config.workspaceRoot, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new SandboxError(
        `patch target "${t}" resolves outside the workspace sandbox.`,
      );
    }
  }
}

export interface GitApplyResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run `git apply` against a patch written to a temp file, with `cwd` set to the
 * sandbox root. When `check` is true, uses `--check` for a non-mutating dry run.
 */
export async function gitApply(
  sandboxRoot: string,
  patch: string,
  options: { check: boolean },
): Promise<GitApplyResult> {
  const dir = await mkdtemp(path.join(tmpdir(), "codex-bridge-patch-"));
  const patchFile = path.join(dir, "change.patch");
  // Normalise to LF; git apply is picky about CRLF in the diff metadata.
  await writeFile(patchFile, patch.replace(/\r\n/g, "\n"), "utf8");

  const args = [
    "apply",
    "--whitespace=nowarn",
    ...(options.check ? ["--check"] : []),
    patchFile,
  ];

  try {
    return await new Promise<GitApplyResult>((resolve, reject) => {
      const child = spawn("git", args, {
        cwd: sandboxRoot,
        shell: false, // git.exe resolves via CreateProcess on Windows
        windowsHide: IS_WINDOWS,
        env: process.env,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
      child.on("error", (err) => reject(err));
      child.on("close", (code) =>
        resolve({ code: code ?? -1, stdout, stderr }),
      );
    });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
