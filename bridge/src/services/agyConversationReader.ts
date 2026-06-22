/**
 * agyConversationReader — capture agy's reply from its local conversation store.
 *
 * WHY THIS EXISTS
 * ----------------
 * The Antigravity `agy` CLI, unlike `codex`, does NOT print the model's reply to
 * stdout in non-interactive (`-p`) mode and exposes no `--output-last-message`
 * equivalent. The reply is only persisted to a per-conversation SQLite database
 * under `~/.gemini/antigravity-cli/conversations/<id>.db`, where each row in the
 * `steps` table holds a protobuf-encoded `step_payload` blob.
 *
 * STRATEGY
 * --------
 *  1. After an `agy -p` run, locate the conversation DB that was written during
 *     the run (newest `.db` modified at/after the run's start time).
 *  2. Read the `steps` table and decode each `step_payload` with a generic
 *     protobuf wire-format scanner (no schema needed — only the stable wire
 *     format is relied upon).
 *  3. The final assistant message lives in the last step with `step_type = 15`;
 *     its text sits in top-level (depth ≤ 1) length-delimited string fields. We
 *     filter out identifiers (UUIDs, `bot-…`, session ids, file URLs, the echoed
 *     prompt) and return the remaining text.
 *
 * This module depends only on the protobuf wire format and the `steps` table
 * shape — both of which are far more stable than agy's internal proto schema.
 */

import fs from "node:fs";
import path from "node:path";
import { config } from "../config/env.js";
import { logger } from "../utils/logger.js";

/** step_type value carried by a final assistant message step. */
const ASSISTANT_STEP_TYPE = 15;

/** Lazily-loaded better-sqlite3 constructor (kept optional for portability). */
type SqliteCtor = new (file: string, opts?: { readonly?: boolean }) => {
  prepare(sql: string): {
    all(...params: unknown[]): Array<Record<string, unknown>>;
  };
  close(): void;
};

let SqliteDatabase: SqliteCtor | undefined;
async function loadSqlite(): Promise<SqliteCtor> {
  if (SqliteDatabase) return SqliteDatabase;
  const mod = await import("better-sqlite3");
  SqliteDatabase = (mod.default ?? mod) as unknown as SqliteCtor;
  return SqliteDatabase;
}

/** A decoded printable leaf from a protobuf blob. */
interface Leaf {
  depth: number;
  field: number;
  text: string;
}

/** Read a base-128 varint starting at `pos`. Returns [value, newPos]. */
function readVarint(buf: Buffer, pos: number): [bigint, number] {
  let shift = 0n;
  let result = 0n;
  while (pos < buf.length) {
    const b = buf[pos++]!;
    result |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) break;
    shift += 7n;
    if (shift > 70n) break; // guard against malformed input
  }
  return [result, pos];
}

/** True if a decoded string is "clean" UTF-8 text (no replacement chars). */
function isPrintable(str: string): boolean {
  for (const ch of str) {
    const x = ch.codePointAt(0)!;
    if (x === 9 || x === 10 || x === 13) continue;
    if (x === 0xfffd) return false;
    if (x < 32) return false;
  }
  return true;
}

/**
 * Generic protobuf scanner. Walks the wire format, recursing into nested
 * length-delimited messages. A length-delimited field that is NOT a nested
 * message and looks like text is collected as a leaf.
 */
function scan(buf: Buffer, depth: number, out: Leaf[]): void {
  let pos = 0;
  while (pos < buf.length) {
    let tag: bigint;
    [tag, pos] = readVarint(buf, pos);
    const field = Number(tag >> 3n);
    const wireType = Number(tag & 7n);
    if (field === 0 || field > 536870911) return; // garbage → bail

    if (wireType === 0) {
      // varint
      [, pos] = readVarint(buf, pos);
    } else if (wireType === 1) {
      pos += 8; // 64-bit
    } else if (wireType === 5) {
      pos += 4; // 32-bit
    } else if (wireType === 2) {
      // length-delimited
      let len: bigint;
      [len, pos] = readVarint(buf, pos);
      const n = Number(len);
      if (n < 0 || pos + n > buf.length) return;
      const sub = buf.subarray(pos, pos + n);
      pos += n;

      const str = sub.toString("utf8");
      const looksText =
        isPrintable(str) && /[A-Za-z0-9]/.test(str) && str.trim().length >= 2;

      const before = out.length;
      if (n > 1) {
        try {
          scan(sub, depth + 1, out);
        } catch {
          /* not a nested message */
        }
      }
      // Only record as a text leaf if recursion produced nothing (i.e. it was a
      // scalar string field, not a sub-message).
      if (out.length === before && looksText) {
        out.push({ depth, field, text: str });
      }
    } else {
      return; // unsupported wire type (3/4 groups) → stop
    }
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Identifiers / scaffolding that are never part of the model's answer. */
function isNoise(text: string, prompt: string): boolean {
  const t = text.trim();
  if (t.length < 2) return true;
  if (UUID_RE.test(t)) return true;
  if (/^bot-[0-9a-f-]+$/i.test(t)) return true;
  if (/^sessionID$/i.test(t)) return true;
  if (/^-?\d+$/.test(t)) return true; // bare numbers / session ids
  if (/^[A-Za-z0-9_-]{20,}$/.test(t) && !/\s/.test(t)) return true; // opaque tokens
  if (/^file:\/\//i.test(t)) return true;
  if (/^[a-z]:[\\/]/i.test(t) && !/\s/.test(t)) return true; // bare paths
  if (prompt && t === prompt.trim()) return true; // echoed prompt
  return false;
}

/** Find the newest conversation DB modified at/after `sinceMs`. */
function findFreshDb(sinceMs: number): string | undefined {
  const dir = config.agyConversationsDir;
  let entries: string[];
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith(".db"));
  } catch {
    return undefined;
  }
  let best: { file: string; mtime: number } | undefined;
  for (const f of entries) {
    const full = path.join(dir, f);
    try {
      const st = fs.statSync(full);
      const m = st.mtimeMs;
      if (m + 1500 < sinceMs) continue; // skip DBs untouched during the run
      if (!best || m > best.mtime) best = { file: full, mtime: m };
    } catch {
      /* ignore */
    }
  }
  return best?.file;
}

/**
 * Extract the assistant's final message from a single conversation DB.
 * Returns undefined if nothing usable is found.
 */
async function extractFromDb(
  dbFile: string,
  prompt: string,
): Promise<string | undefined> {
  const Sqlite = await loadSqlite();
  let db: InstanceType<SqliteCtor> | undefined;
  try {
    db = new Sqlite(dbFile, { readonly: true });
    const rows = db
      .prepare(
        "SELECT idx, step_type, step_payload FROM steps ORDER BY idx ASC",
      )
      .all() as Array<{
      idx: number;
      step_type: number;
      step_payload: Buffer | null;
    }>;

    // Prefer the LAST assistant step; fall back to scanning every step.
    const assistantSteps = rows.filter(
      (r) => r.step_type === ASSISTANT_STEP_TYPE && r.step_payload,
    );
    const ordered = assistantSteps.length > 0 ? assistantSteps : rows;

    for (let i = ordered.length - 1; i >= 0; i--) {
      const payload = ordered[i]!.step_payload;
      if (!payload || payload.length === 0) continue;
      const leaves: Leaf[] = [];
      try {
        scan(Buffer.from(payload), 0, leaves);
      } catch {
        continue;
      }
      const candidates = leaves
        .filter((l) => l.depth <= 1 && !isNoise(l.text, prompt))
        .map((l) => l.text.trim());
      if (candidates.length === 0) continue;
      // The answer is the longest coherent candidate (full message lives in one
      // string field); de-duplicate repeats (agy stores the text in 2 fields).
      const unique = [...new Set(candidates)].sort(
        (a, b) => b.length - a.length,
      );
      const answer = unique[0];
      if (answer && answer.length >= 1) return answer;
    }
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

/**
 * Poll for, and return, agy's final reply for a run that began at `startedAtMs`.
 * `prompt` is supplied so the echoed prompt can be filtered out of candidates.
 */
export async function captureAgyReply(
  startedAtMs: number,
  prompt: string,
  deadlineMs: number,
): Promise<string> {
  const pollEvery = 400;
  let lastDb: string | undefined;

  while (Date.now() < deadlineMs) {
    const dbFile = findFreshDb(startedAtMs);
    if (dbFile) {
      lastDb = dbFile;
      try {
        const text = await extractFromDb(dbFile, prompt);
        if (text && text.trim() !== "") return text;
      } catch (err) {
        logger.debug("conversation read attempt failed", {
          dbFile,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    await new Promise((r) => setTimeout(r, pollEvery));
  }

  throw new Error(
    `Could not capture agy's reply from the conversation store ` +
      `(${config.agyConversationsDir}). ` +
      (lastDb
        ? `Latest DB "${path.basename(lastDb)}" held no readable assistant ` +
          `message — agy's step format may have changed.`
        : `No conversation DB was written during the run — the agy call may ` +
          `have failed or timed out before producing a reply.`),
  );
}
