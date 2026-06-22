/**
 * Tool: apply_patch
 *
 * The explicit WRITE path of the bridge. It applies a unified diff (typically
 * produced by `generate_patch`) to files inside the workspace sandbox using
 * `git apply`.
 *
 * This is the one tool that mutates the repository, and it does so only when
 * Claude — the orchestrator and final decision maker — explicitly calls it.
 * Codex still never writes on its own; the recommended flow is:
 *
 *     generate_patch  ->  (Claude reviews)  ->  apply_patch
 *
 * Safety:
 *  - Every path referenced by the diff is sandbox-validated before any write.
 *  - A dry run (`git apply --check`) always runs first; if it fails, nothing is
 *    modified and the git error is returned.
 *  - `dryRun: true` validates only and reports what *would* change.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { resolveWorkspace } from "../utils/files.js";
import {
  extractPatchTargets,
  validateTargetsInSandbox,
  gitApply,
} from "../utils/patch.js";
import { BridgeValidationError, BackendError } from "../utils/errors.js";
import { enforcePromptLimit, ok, handler } from "./shared.js";

const inputSchema = {
  patch: z
    .string()
    .min(1)
    .describe("A unified git diff (as produced by generate_patch) to apply."),
  workspace: z
    .string()
    .optional()
    .describe(
      "Optional workspace sub-directory the patch paths are relative to " +
        "(must stay inside the sandbox root). Defaults to the sandbox root.",
    ),
  dryRun: z
    .boolean()
    .default(false)
    .describe("If true, only validate the patch (git apply --check); do not write."),
};

const outputSchema = {
  applied: z.boolean().describe("True if files were actually modified on disk."),
  dryRun: z.boolean().describe("Whether this was a validate-only run."),
  files: z.array(z.string()).describe("Paths the patch references."),
  message: z.string().describe("Human-readable outcome."),
};

export function registerApplyPatch(server: McpServer): void {
  server.registerTool(
    "apply_patch",
    {
      title: "Apply Patch",
      description:
        "Apply a unified git diff to files in the workspace sandbox via " +
        "`git apply`. This is the explicit write path — use it after " +
        "generate_patch once Claude has approved the change. Supports dryRun.",
      inputSchema,
      outputSchema,
    },
    handler<{ patch: string; workspace?: string; dryRun?: boolean }>(
      "apply_patch",
      async (args) => {
        enforcePromptLimit(args.patch, "patch");
        const sandboxRoot = resolveWorkspace(args.workspace);

        // 1) Parse + sandbox-validate every referenced path.
        const targets = extractPatchTargets(args.patch);
        if (targets.length === 0) {
          throw new BridgeValidationError(
            "No recognizable diff headers (diff --git / +++ / ---) found in the patch.",
          );
        }
        validateTargetsInSandbox(sandboxRoot, targets);

        // 2) Always dry-run first so a bad patch never half-applies.
        const check = await gitApply(sandboxRoot, args.patch, { check: true });
        if (check.code !== 0) {
          throw new BackendError(
            `Patch does not apply cleanly (git apply --check): ${
              check.stderr.trim() || check.stdout.trim() || "unknown error"
            }`,
          );
        }

        if (args.dryRun) {
          return ok(
            {
              applied: false,
              dryRun: true,
              files: targets,
              message: `Patch validated; would modify ${targets.length} path(s).`,
            },
            `Dry run OK — patch applies cleanly to: ${targets.join(", ")}`,
          );
        }

        // 3) Apply for real.
        const result = await gitApply(sandboxRoot, args.patch, { check: false });
        if (result.code !== 0) {
          throw new BackendError(
            `git apply failed: ${result.stderr.trim() || result.stdout.trim()}`,
          );
        }

        return ok(
          {
            applied: true,
            dryRun: false,
            files: targets,
            message: `Applied patch to ${targets.length} path(s).`,
          },
          `Applied patch to: ${targets.join(", ")}`,
        );
      },
    ),
  );
}
