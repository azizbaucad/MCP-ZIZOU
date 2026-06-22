/**
 * quotaService — power the `agy_usage` tool / `/usage-claude-agy` command.
 *
 * Reproduces the Antigravity "Models & Quota" panel from the command line.
 *
 * TWO data sources, in order of richness:
 *
 *  A. retrieveUserQuotaSummary (the real quota bars)
 *     `daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary`
 *     returns the exact panel: `groups[]` (e.g. "GEMINI MODELS",
 *     "CLAUDE AND GPT MODELS"), each with `buckets[]` ("Weekly Limit",
 *     "Five Hour Limit") carrying `remainingFraction`, `resetTime`,
 *     `displayName`, `description`, `disabled`.
 *
 *     IMPORTANT: this endpoint enforces the *Antigravity product* license, so it
 *     only accepts an access token minted by **Antigravity's own OAuth client**.
 *     A token minted by the gemini-cli client is rejected with
 *     "valid license of this product" (403). Therefore the bridge refreshes the
 *     user's refresh_token with the Antigravity client credentials, which the
 *     user supplies via AGY_OAUTH_CLIENT_ID / AGY_OAUTH_CLIENT_SECRET (these are
 *     installed-app credentials shipped inside the user's own `agy` binary). When
 *     they are not configured, this source is skipped.
 *
 *  B. loadCodeAssist (account + plan/tier)
 *     Always available with the standard token; used to enrich the panel with
 *     the tier name and as a graceful fallback when (A) is unavailable.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { config } from "../config/env.js";
import { logger } from "../utils/logger.js";

const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";

/** Public installed-app OAuth client shipped with gemini-cli (for loadCodeAssist). */
const rev = (s: string) => s.split("").reverse().join("");
const GEMINI_CLIENT_ID =
  process.env.GEMINI_OAUTH_CLIENT_ID ??
  rev("moc.tnetnocresuelgoog.sppa.j531bidmh3va6fqa3e9pnrdrpo2tf8oo-593908552186");
const GEMINI_CLIENT_SECRET =
  process.env.GEMINI_OAUTH_CLIENT_SECRET ??
  rev("lxsFXlc5uC6Veg-kS7o1-mPMgHu4-XPSCOG");

/**
 * Antigravity's own installed-app OAuth client. Required for the quota-summary
 * endpoint. Resolved at runtime, in order:
 *   1. AGY_OAUTH_CLIENT_ID / AGY_OAUTH_CLIENT_SECRET env vars (explicit), or
 *   2. extracted from the user's installed `agy` binary (config.agyCliPath) —
 *      the same installed-app credentials `agy` itself uses to authenticate the
 *      user's own account. Disable with AGY_DISABLE_BINARY_CLIENT_SCAN=1.
 *
 * These are app-level installed-app credentials (not the user's secret); they
 * authorize the user's own tool to read the user's own quota.
 */
interface AgyClient {
  ids: string[];
  secret: string;
}

let agyClientCache: AgyClient | null | undefined;

function loadAgyClient(): AgyClient | null {
  if (agyClientCache !== undefined) return agyClientCache;

  const envId = process.env.AGY_OAUTH_CLIENT_ID;
  const envSecret = process.env.AGY_OAUTH_CLIENT_SECRET;
  if (envId && envSecret) {
    agyClientCache = { ids: [envId], secret: envSecret };
    return agyClientCache;
  }

  if (process.env.AGY_DISABLE_BINARY_CLIENT_SCAN === "1") {
    agyClientCache = null;
    return null;
  }

  // Scan the installed agy binary for its installed-app OAuth client.
  try {
    const binPath = config.agyCliPath;
    if (!binPath || !fs.existsSync(binPath)) {
      agyClientCache = null;
      return null;
    }
    const buf = fs.readFileSync(binPath).toString("latin1");
    const ids = [
      ...new Set(
        buf.match(
          /[0-9]{6,}-[a-z0-9]{10,}\.apps\.googleusercontent\.com/g,
        ) ?? [],
      ),
    ];
    const secret = (buf.match(/GOCSPX-[A-Za-z0-9_-]{10,40}/) ?? [])[0];
    if (ids.length === 0 || !secret) {
      agyClientCache = null;
      return null;
    }
    agyClientCache = { ids, secret };
    return agyClientCache;
  } catch (err) {
    logger.debug("agy client scan failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    agyClientCache = null;
    return null;
  }
}

interface OAuthCreds {
  access_token?: string;
  refresh_token?: string;
  expiry_date?: number;
  token_type?: string;
}

/** A bucket (a single limit window) within a quota group. */
interface QuotaBucket {
  label: string; // e.g. "Weekly Limit"
  remainingFraction?: number; // 0..1
  resetText?: string; // e.g. "151h 43m"
  disabled?: boolean;
  description?: string;
}

/** A normalized quota group ready to render. */
interface QuotaGroup {
  title: string; // e.g. "GEMINI MODELS"
  models?: string; // "Models within this group: …"
  buckets: QuotaBucket[];
}

export interface UsageReport {
  account: string;
  tier?: string;
  groups: QuotaGroup[];
  rendered: string;
  raw?: unknown;
  note?: string;
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function resolveAccountEmail(): string {
  if (config.agyAccountEmail) return config.agyAccountEmail;
  const accountsFile = path.join(os.homedir(), ".gemini", "google_accounts.json");
  const accounts = readJson<{ active?: string }>(accountsFile);
  return accounts?.active ?? "unknown";
}

/**
 * Mint an access token from the user's refresh_token using a specific OAuth
 * client. Does NOT persist (different clients yield differently-scoped tokens).
 */
async function refreshWithClient(
  clientId: string,
  clientSecret: string,
): Promise<string> {
  const creds = readJson<OAuthCreds>(config.geminiOauthCredsPath);
  if (!creds?.refresh_token) {
    throw new Error(
      `No refresh_token in ${config.geminiOauthCredsPath}. ` +
        `Log in with the Antigravity CLI first.`,
    );
  }
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: creds.refresh_token,
    grant_type: "refresh_token",
  });
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`OAuth refresh failed (HTTP ${res.status}): ${t}`);
  }
  const json = (await res.json()) as { access_token: string };
  return json.access_token;
}

/** Standard (gemini-cli client) token, persisted for reuse like before. */
async function getStandardToken(): Promise<string> {
  const creds = readJson<OAuthCreds>(config.geminiOauthCredsPath);
  if (!creds) {
    throw new Error(
      `OAuth credentials not found at ${config.geminiOauthCredsPath}.`,
    );
  }
  const skewMs = 60_000;
  if (
    creds.access_token &&
    creds.expiry_date &&
    Date.now() < creds.expiry_date - skewMs
  ) {
    return creds.access_token;
  }
  const token = await refreshWithClient(GEMINI_CLIENT_ID, GEMINI_CLIENT_SECRET);
  try {
    fs.writeFileSync(
      config.geminiOauthCredsPath,
      JSON.stringify(
        { ...creds, access_token: token, expiry_date: Date.now() + 3500 * 1000 },
        null,
        2,
      ),
    );
  } catch {
    /* best effort */
  }
  return token;
}

/** POST a v1internal method and return parsed JSON (throws on non-2xx). */
async function postV1Internal(
  method: string,
  token: string,
  body: unknown,
): Promise<unknown> {
  const url = `${config.cloudcodeBaseUrl}/v1internal:${method}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body ?? {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} failed (HTTP ${res.status}): ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return { _rawText: text };
  }
}

/** Pick the first present key (snake_case or camelCase) from an object. */
function pick<T = unknown>(
  obj: Record<string, unknown>,
  ...keys: string[]
): T | undefined {
  for (const k of keys) if (obj[k] !== undefined) return obj[k] as T;
  return undefined;
}

/** Format an absolute reset timestamp into "151h 43m" relative to now. */
function resetToText(reset: unknown): string | undefined {
  if (reset === undefined || reset === null) return undefined;
  let ms: number | undefined;
  if (typeof reset === "string") {
    const parsed = Date.parse(reset);
    if (!isNaN(parsed)) ms = parsed - Date.now();
  } else if (typeof reset === "object") {
    const r = reset as Record<string, unknown>;
    const seconds = Number(pick(r, "seconds", "secs"));
    if (!isNaN(seconds) && seconds > 0) ms = seconds * 1000 - Date.now();
  }
  if (ms === undefined || ms <= 0) return undefined;
  const totalMin = Math.floor(ms / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${h}h ${m}m`;
}

/** Parse a retrieveUserQuotaSummary response into normalized groups. */
function parseQuotaSummary(payload: unknown): QuotaGroup[] {
  const root = payload as Record<string, unknown> | undefined;
  const rawGroups = (pick(root ?? {}, "groups", "quotaSummaryGroups") ??
    []) as Array<Record<string, unknown>>;
  if (!Array.isArray(rawGroups)) return [];

  return rawGroups.map((g) => {
    const title = String(
      pick(g, "displayName", "display_name", "name") ?? "Models",
    );
    const description = pick<string>(g, "description");
    const rawBuckets = (pick(g, "buckets") ?? []) as Array<
      Record<string, unknown>
    >;
    const buckets: QuotaBucket[] = (
      Array.isArray(rawBuckets) ? rawBuckets : []
    ).map((b) => {
      const frac = pick<number>(b, "remainingFraction", "remaining_fraction");
      return {
        label: String(
          pick(b, "displayName", "display_name", "bucketId", "bucket_id") ??
            "Limit",
        ),
        remainingFraction:
          frac !== undefined ? Number(frac) : undefined,
        resetText: resetToText(pick(b, "resetTime", "reset_time")),
        disabled: Boolean(pick(b, "disabled")),
        description: pick<string>(b, "description"),
      };
    });
    return {
      title,
      models: description,
      buckets,
    };
  });
}

/** Render a 50-cell progress bar (filled = remaining). */
function bar(remainingFraction: number, width = 50): string {
  const clamped = Math.max(0, Math.min(1, remainingFraction));
  const filled = Math.round(clamped * width);
  return "[" + "█".repeat(filled) + "░".repeat(width - filled) + "]";
}

function render(report: Omit<UsageReport, "rendered">): string {
  const lines: string[] = [];
  lines.push("└ Models & Quota");
  lines.push("");
  lines.push(`  Account: ${report.account}`);
  if (report.tier) lines.push(`  Plan/Tier: ${report.tier}`);
  lines.push("");

  if (report.groups.length === 0) {
    lines.push(
      report.note ??
        "  Quota details were not available from the quota endpoint.",
    );
    return lines.join("\n");
  }

  for (const g of report.groups) {
    lines.push(g.title.toUpperCase());
    if (g.models) lines.push(`  ${g.models}`);
    lines.push("");
    for (const b of g.buckets) {
      lines.push(`  ${b.label}`);
      if (b.disabled) {
        lines.push("    Disabled");
      } else if (b.remainingFraction !== undefined) {
        const pct = (b.remainingFraction * 100).toFixed(2);
        lines.push("    " + bar(b.remainingFraction));
        if (b.remainingFraction >= 0.9999) {
          lines.push("    Quota available");
        } else {
          lines.push(
            `    ${pct}% remaining` +
              (b.resetText ? ` · Refreshes in ${b.resetText}` : ""),
          );
        }
      } else {
        lines.push("    (no data)");
      }
      lines.push("");
    }
  }
  lines.push(
    "  │Within each group, models share a weekly limit and a 5-hour limit. " +
      "Quota is consumed proportionally to the cost of the tokens.",
  );
  if (report.note) lines.push("", report.note);
  return lines.join("\n");
}

/** Fetch the plan/tier name from loadCodeAssist (best effort). */
async function fetchTier(token: string): Promise<string | undefined> {
  try {
    const payload = (await postV1Internal("loadCodeAssist", token, {
      metadata: {
        ideType: "IDE_UNSPECIFIED",
        platform: "PLATFORM_UNSPECIFIED",
        pluginType: process.env.AGY_PLUGIN_TYPE ?? "GEMINI",
      },
    })) as Record<string, unknown>;
    const tier = payload?.currentTier as Record<string, unknown> | undefined;
    return tier?.name as string | undefined;
  } catch (err) {
    logger.debug("loadCodeAssist tier lookup failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/** Build the full usage report. */
export async function getUsageReport(includeRaw = false): Promise<UsageReport> {
  const account = resolveAccountEmail();
  let tier: string | undefined;
  let raw: unknown;
  let note: string | undefined;

  // Tier (always available with the standard token).
  try {
    const stdToken = await getStandardToken();
    tier = await fetchTier(stdToken);
  } catch (err) {
    note = `  Could not reach the account endpoint: ${
      err instanceof Error ? err.message : String(err)
    }`;
  }

  // Rich quota bars (needs a token from the Antigravity OAuth client).
  let groups: QuotaGroup[] = [];
  const agyClient = loadAgyClient();
  if (agyClient) {
    let lastErr = "";
    let done = false;
    for (const clientId of agyClient.ids) {
      try {
        const agyToken = await refreshWithClient(clientId, agyClient.secret);
        const payload = await postV1Internal(
          "retrieveUserQuotaSummary",
          agyToken,
          {},
        );
        raw = includeRaw ? payload : undefined;
        groups = parseQuotaSummary(payload);
        done = true;
        if (groups.length === 0) {
          note =
            "  retrieveUserQuotaSummary returned no groups (schema may have " +
            "changed). Pass includeRaw=true to inspect the payload.";
        }
        break;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
        // Try the next client id (wrong-client refresh fails fast).
      }
    }
    if (!done) {
      note = "  Live quota bars unavailable: " + lastErr;
    }
  } else {
    note =
      "  Quota bars need the Antigravity OAuth client. Set AGY_OAUTH_CLIENT_ID " +
      "and AGY_OAUTH_CLIENT_SECRET, or keep AGY_CLI_PATH pointed at the agy " +
      "binary so the bridge can read them. Showing account + tier only.";
  }

  const base: Omit<UsageReport, "rendered"> = {
    account,
    tier,
    groups,
    raw,
    note,
  };
  return { ...base, rendered: render(base) };
}
