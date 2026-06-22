/**
 * Shared review engine.
 *
 * `review_code`, `security_review`, and `performance_review` differ only in the
 * *lens* they ask Codex to apply. This module centralizes the file gathering,
 * prompt construction, JSON parsing, and graceful fallback so each tool is just
 * a thin wrapper that supplies a focus instruction (DRY + Single
 * Responsibility).
 */

import { codexProvider } from "../services/codexProvider.js";
import { readFilesSafe, renderFilesForPrompt } from "../utils/files.js";
import { parseJsonLoose, toStringArray } from "../utils/json.js";
import { enforcePromptLimit } from "./shared.js";
import { logger } from "../utils/logger.js";
import type { ReviewReport, ReviewFinding } from "../types/index.js";

const REVIEW_SYSTEM =
  "You are Claude, a meticulous senior code reviewer invoked by another coding " +
  "agent (Codex or Agy). You never modify files. You respond with STRICT JSON " +
  "only — no prose, no markdown fences — matching exactly this schema:\n" +
  `{
  "summary": string,
  "issues": [{ "title": string, "detail": string, "severity": "low"|"medium"|"high"|"critical", "location": string }],
  "risks":  [{ "title": string, "detail": string, "severity": "low"|"medium"|"high"|"critical", "location": string }],
  "recommendations": [string]
}` +
  "\n\nRules:\n" +
  "- Itemize EVERY concrete problem you find as its OWN object in `issues` " +
  "(with title, detail, severity, and a file:line `location`). Never leave " +
  "`issues` empty when the summary mentions a defect.\n" +
  "- `summary` is a single-sentence overview only — not the place to hide " +
  "findings.\n" +
  "- Put latent/forward-looking concerns in `risks` and actionable fixes in " +
  "`recommendations`.";

export interface ReviewOptions {
  /** File paths to review. */
  files: readonly string[];
  /** The reviewer's question / instruction. */
  question: string;
  /** Optional workspace sub-directory. */
  workspace?: string;
  /** A focus lens prepended to the question (e.g. security, performance). */
  focus?: string;
}

/**
 * Perform a structured review and return a normalized ReviewReport plus the
 * backend that served it.
 */
export async function performReview(
  opts: ReviewOptions,
): Promise<{ report: ReviewReport; backend: string; model?: string }> {
  const files = await readFilesSafe(opts.files, opts.workspace);
  const transcript = renderFilesForPrompt(files);

  const focusLine = opts.focus ? `Review focus: ${opts.focus}\n` : "";
  const prompt =
    `${focusLine}Reviewer question: ${opts.question}\n\n` +
    `Analyze the following ${files.length} file(s) and return the JSON review object.\n\n` +
    transcript;

  enforcePromptLimit(prompt, "review payload");

  const result = await codexProvider.complete({
    system: REVIEW_SYSTEM,
    prompt,
    sandbox: "read-only", // reviews only analyze; never write
  });

  const report = normalizeReport(result.text);
  return { report, backend: result.backend, model: result.model };
}

/**
 * Convert Codex's (hopefully JSON) output into a guaranteed-valid ReviewReport.
 * If JSON parsing fails entirely, we degrade to a summary-only report rather
 * than throwing, so Claude still receives Codex's prose.
 */
function normalizeReport(raw: string): ReviewReport {
  const parsed = parseJsonLoose<Partial<ReviewReport>>(raw);
  if (!parsed) {
    logger.warn("Review output was not valid JSON; returning prose summary.");
    return {
      summary: raw.trim(),
      issues: [],
      risks: [],
      recommendations: [],
    };
  }

  return {
    summary: typeof parsed.summary === "string" ? parsed.summary : "",
    issues: normalizeFindings(parsed.issues),
    risks: normalizeFindings(parsed.risks),
    recommendations: toStringArray(parsed.recommendations),
  };
}

function normalizeFindings(value: unknown): ReviewFinding[] {
  if (!Array.isArray(value)) return [];
  const allowed = new Set(["low", "medium", "high", "critical"]);
  return value
    .map((v): ReviewFinding | undefined => {
      if (typeof v === "string") {
        return { title: v.slice(0, 80), detail: v };
      }
      if (v && typeof v === "object") {
        const o = v as Record<string, unknown>;
        const sev =
          typeof o.severity === "string" && allowed.has(o.severity)
            ? (o.severity as ReviewFinding["severity"])
            : undefined;
        return {
          title: typeof o.title === "string" ? o.title : "Finding",
          detail:
            typeof o.detail === "string"
              ? o.detail
              : JSON.stringify(o),
          ...(sev ? { severity: sev } : {}),
          ...(typeof o.location === "string" && o.location
            ? { location: o.location }
            : {}),
        };
      }
      return undefined;
    })
    .filter((f): f is ReviewFinding => f !== undefined);
}
