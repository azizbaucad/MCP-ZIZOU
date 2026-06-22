/**
 * Robust extraction of JSON from free-form model output.
 *
 * LLMs frequently wrap JSON in prose or markdown fences even when asked not to.
 * These helpers pull out the first balanced JSON object/array and parse it,
 * degrading gracefully when the model returns nothing parseable.
 */

/** Strip a leading/trailing ```json … ``` (or plain ```) fence if present. */
function stripCodeFence(text: string): string {
  const fence = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fence?.[1]?.trim() ?? text.trim();
}

/**
 * Find the first balanced JSON object or array within `text`. Returns the raw
 * substring, or undefined if none is found. Respects string literals so braces
 * inside strings don't unbalance the scan.
 */
function extractFirstJson(text: string): string | undefined {
  const start = text.search(/[[{]/);
  if (start === -1) return undefined;

  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

/**
 * Parse model output into a typed object. Returns `undefined` if no valid JSON
 * could be recovered (callers then fall back to treating the text as prose).
 */
export function parseJsonLoose<T>(raw: string): T | undefined {
  const candidates = [stripCodeFence(raw), raw];
  for (const candidate of candidates) {
    const slice = extractFirstJson(candidate) ?? candidate.trim();
    try {
      return JSON.parse(slice) as T;
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

/** Coerce an unknown value into a string array (tolerates strings/objects). */
export function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((v) =>
        typeof v === "string" ? v : v == null ? "" : JSON.stringify(v),
      )
      .filter((s) => s.length > 0);
  }
  if (typeof value === "string" && value.trim() !== "") return [value.trim()];
  return [];
}
