/**
 * ElevenLabs tools for the AGY bridge.
 *
 * The tools are finite and on-demand. There is no permanent watcher, browser
 * scraping, or operating-system voice fallback. A bounded wait is available
 * only when a caller explicitly requests an asset handoff check.
 */

import { access, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { config } from "../config/env.js";
import {
  BackendError,
  BridgeValidationError,
  NoBackendError,
  SandboxError,
  withTimeout,
} from "../utils/errors.js";
import { handler, ok } from "./shared.js";

const statusInputSchema = {
  projectPath: z.string().optional().describe("Optional project folder under ELEVENLABS_OUTPUT_ROOT to inspect."),
};

const statusOutputSchema = {
  apiKeyConfigured: z.boolean(),
  apiBaseUrl: z.string(),
  outputRoot: z.string(),
  projectPath: z.string(),
  audioFiles: z.array(z.object({ fileName: z.string(), bytes: z.number() })),
  note: z.string(),
};

const voicesOutputSchema = {
  voices: z.array(z.object({
    voiceId: z.string(),
    name: z.string(),
    category: z.string().optional(),
    labels: z.record(z.string(), z.string()).optional(),
  })),
  count: z.number(),
  note: z.string(),
};

const accountOutputSchema = {
  keySource: z.enum(["environment", "file"]),
  keyFile: z.string(),
  tier: z.string().nullable(),
  status: z.string().nullable(),
  characterCount: z.number().nullable(),
  characterLimit: z.number().nullable(),
  remainingCharacters: z.number().nullable(),
  nextResetUnix: z.number().nullable(),
  note: z.string(),
};

const voiceJobSchema = z.object({
  voiceId: z.string().min(1).describe("ElevenLabs voice ID; never a secret."),
  text: z.string().min(1).describe("Text to synthesize."),
  outputFileName: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\.mp3$/i).describe("A simple MP3 filename, without folders."),
});

const synthInputSchema = {
  projectPath: z.string().describe("Absolute or relative project folder under ELEVENLABS_OUTPUT_ROOT."),
  ...voiceJobSchema.shape,
};

const batchInputSchema = {
  projectPath: z.string().describe("Absolute or relative project folder under ELEVENLABS_OUTPUT_ROOT."),
  jobs: z.array(voiceJobSchema).min(1).max(32).describe("Finite ordered voice jobs."),
};

const batchOutputSchema = {
  projectPath: z.string(),
  completed: z.array(z.string()),
  failed: z.array(z.object({ fileName: z.string(), message: z.string() })),
  note: z.string(),
};

const waitInputSchema = {
  projectPath: z.string().describe("Project folder under ELEVENLABS_OUTPUT_ROOT."),
  expectedFiles: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\.(mp3|wav)$/i)).min(1).max(64),
  timeoutMs: z.number().int().min(0).max(600_000).default(0).describe("Finite wait in milliseconds; 0 performs one immediate check."),
  pollIntervalMs: z.number().int().min(250).max(10_000).default(1_000),
};

const waitOutputSchema = {
  projectPath: z.string(),
  ready: z.boolean(),
  presentFiles: z.array(z.string()),
  missingFiles: z.array(z.string()),
  waitedMs: z.number(),
  note: z.string(),
};

function resolveInsideRoot(candidate: string, label: string): string {
  const root = path.resolve(config.elevenLabsOutputRoot);
  const resolved = path.resolve(candidate);
  const relative = path.relative(root, resolved);
  if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) return resolved;
  throw new SandboxError(`${label} must remain under ${root}.`);
}

function projectFolder(projectPath: string): string {
  return resolveInsideRoot(path.isAbsolute(projectPath) ? projectPath : path.join(config.elevenLabsOutputRoot, projectPath), "projectPath");
}

async function readElevenLabsKey(): Promise<string | undefined> {
  if (config.elevenLabsApiKey) return config.elevenLabsApiKey;
  try {
    const raw = (await readFile(config.elevenLabsApiKeyFile, "utf8")).trim();
    const labelled = raw.match(/^(?:api[\s_-]*key|key)[\s_-]*:\s*(.+)$/i);
    const value = (labelled?.[1] ?? raw).trim();
    return value || undefined;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "";
    if (code === "ENOENT" || code === "EACCES") return undefined;
    throw error;
  }
}

async function listAudioFiles(folder: string): Promise<Array<{ fileName: string; bytes: number }>> {
  let entries;
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "";
    if (code === "ENOENT") return [];
    throw error;
  }
  const files: Array<{ fileName: string; bytes: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(mp3|wav)$/i.test(entry.name)) continue;
    const details = await stat(path.join(folder, entry.name));
    files.push({ fileName: entry.name, bytes: details.size });
  }
  return files.sort((a, b) => a.fileName.localeCompare(b.fileName));
}

async function synthesizeOne(args: { folder: string; voiceId: string; text: string; outputFileName: string; apiKey: string }): Promise<string> {
  if (args.text.length > config.maxPromptChars) throw new BridgeValidationError(`text too large: ${args.text.length} chars, limit is ${config.maxPromptChars}.`);
  const outputPath = resolveInsideRoot(path.join(args.folder, args.outputFileName), "outputFileName");
  const endpoint = `${config.elevenLabsApiBaseUrl}/text-to-speech/${encodeURIComponent(args.voiceId)}?output_format=mp3_44100_128`;
  const response = await withTimeout(fetch(endpoint, {
    method: "POST",
    headers: { Accept: "audio/mpeg", "Content-Type": "application/json", "xi-api-key": args.apiKey },
    body: JSON.stringify({ text: args.text, model_id: config.elevenLabsModelId }),
  }), config.elevenLabsRequestTimeoutMs, "ElevenLabs synthesis");
  if (!response.ok) throw new BackendError(`ElevenLabs returned HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
  const audio = Buffer.from(await response.arrayBuffer());
  if (audio.byteLength === 0) throw new BackendError("ElevenLabs returned an empty audio response.");
  await writeFile(outputPath, audio, { flag: "wx" }).catch((error) => {
    const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "";
    if (code === "EEXIST") throw new BridgeValidationError(`Refusing to overwrite existing output: ${outputPath}`);
    throw error;
  });
  return outputPath;
}

async function elevenLabsRequest(pathname: string, apiKey: string): Promise<unknown> {
  const response = await withTimeout(fetch(`${config.elevenLabsApiBaseUrl}${pathname}`, {
    headers: { Accept: "application/json", "xi-api-key": apiKey },
  }), config.elevenLabsRequestTimeoutMs, "ElevenLabs request");
  if (!response.ok) throw new BackendError(`ElevenLabs returned HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
  return response.json() as Promise<unknown>;
}

export function registerElevenLabs(server: McpServer): void {
  server.registerTool("elevenlabs_list_voices", {
    title: "List ElevenLabs Voices",
    description: "Read the available ElevenLabs voices and labels without generating audio or spending characters.",
    inputSchema: {},
    outputSchema: voicesOutputSchema,
  }, handler("elevenlabs_list_voices", async () => {
    const apiKey = await readElevenLabsKey();
    if (!apiKey) throw new NoBackendError("No ElevenLabs key is configured; voice discovery is unavailable.");
    const payload = await elevenLabsRequest("/voices", apiKey);
    const rawVoices = payload && typeof payload === "object" && "voices" in payload ? (payload as { voices: unknown }).voices : [];
    const voices = Array.isArray(rawVoices) ? rawVoices.flatMap((voice) => {
      if (!voice || typeof voice !== "object") return [];
      const item = voice as { voice_id?: unknown; name?: unknown; category?: unknown; labels?: unknown };
      if (typeof item.voice_id !== "string" || typeof item.name !== "string") return [];
      const labels = item.labels && typeof item.labels === "object" ? Object.fromEntries(Object.entries(item.labels).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : undefined;
      return [{ voiceId: item.voice_id, name: item.name, category: typeof item.category === "string" ? item.category : undefined, labels }];
    }) : [];
    const result = { voices, count: voices.length, note: "Voice discovery is read-only; use a selected voiceId in an explicit film batch." };
    return ok(result, JSON.stringify(result, null, 2));
  }));

  server.registerTool("elevenlabs_account_status", {
    title: "ElevenLabs Account Status",
    description: "Read the subscription and character quota for the currently configured ElevenLabs key. Never returns the key value and never generates audio.",
    inputSchema: {},
    outputSchema: accountOutputSchema,
  }, handler("elevenlabs_account_status", async () => {
    const apiKey = await readElevenLabsKey();
    if (!apiKey) throw new NoBackendError("No ElevenLabs key is configured; account status is unavailable.");
    const payload = await elevenLabsRequest("/user/subscription", apiKey);
    const item = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const characterCount = typeof item.character_count === "number" ? item.character_count : null;
    const characterLimit = typeof item.character_limit === "number" ? item.character_limit : null;
    const result = {
      keySource: process.env.ELEVENLABS_API_KEY ? "environment" as const : "file" as const,
      keyFile: config.elevenLabsApiKeyFile,
      tier: typeof item.tier === "string" ? item.tier : null,
      status: typeof item.status === "string" ? item.status : null,
      characterCount,
      characterLimit,
      remainingCharacters: characterCount !== null && characterLimit !== null ? Math.max(0, characterLimit - characterCount) : null,
      nextResetUnix: typeof item.next_character_count_reset_unix === "number" ? item.next_character_count_reset_unix : null,
      note: "Read-only account check. The API key value is never returned; no audio was generated.",
    };
    return ok(result, JSON.stringify(result, null, 2));
  }));

  server.registerTool("elevenlabs_status", {
    title: "ElevenLabs Status & Voice Inventory",
    description: "Inspect ElevenLabs configuration and local MP3/WAV voice assets. Read-only, finite, and never a watcher.",
    inputSchema: statusInputSchema,
    outputSchema: statusOutputSchema,
  }, handler<{ projectPath?: string }>("elevenlabs_status", async (args) => {
    const folder = args.projectPath ? projectFolder(args.projectPath) : config.elevenLabsOutputRoot;
    const key = await readElevenLabsKey();
    const result = {
      apiKeyConfigured: Boolean(key),
      apiBaseUrl: config.elevenLabsApiBaseUrl,
      outputRoot: config.elevenLabsOutputRoot,
      projectPath: folder,
      audioFiles: await listAudioFiles(folder),
      note: key ? "Synthesis is available for an explicitly requested film voice batch." : "No ElevenLabs key is configured; local inventory is available, synthesis is blocked.",
    };
    return ok(result, JSON.stringify(result, null, 2));
  }));

  server.registerTool("elevenlabs_synthesize", {
    title: "ElevenLabs Synthesize Voice",
    description: "Generate one MP3 with ElevenLabs into an allowlisted film project folder. Uses the configured local key file; never substitutes a computer voice.",
    inputSchema: synthInputSchema,
    outputSchema: { outputPath: z.string(), voiceId: z.string(), modelId: z.string(), characterCount: z.number(), note: z.string() },
  }, handler<{ projectPath: string; voiceId: string; text: string; outputFileName: string }>("elevenlabs_synthesize", async (args) => {
    const apiKey = await readElevenLabsKey();
    if (!apiKey) throw new NoBackendError("No ElevenLabs key is configured; no audio was generated or substituted.");
    const folder = projectFolder(args.projectPath);
    await mkdir(folder, { recursive: true });
    const outputPath = await synthesizeOne({ ...args, folder, apiKey });
    const result = { outputPath, voiceId: args.voiceId, modelId: config.elevenLabsModelId, characterCount: args.text.length, note: "Generated by ElevenLabs. No computer voice was used." };
    return ok(result, `ElevenLabs audio written to ${outputPath}`);
  }));

  server.registerTool("elevenlabs_synthesize_batch", {
    title: "ElevenLabs Batch Voice Handoff",
    description: "Generate a finite ordered batch of film voices. Stops after the supplied jobs and never starts a permanent watcher.",
    inputSchema: batchInputSchema,
    outputSchema: batchOutputSchema,
  }, handler<{ projectPath: string; jobs: Array<{ voiceId: string; text: string; outputFileName: string }> }>("elevenlabs_synthesize_batch", async (args) => {
    const apiKey = await readElevenLabsKey();
    if (!apiKey) throw new NoBackendError("No ElevenLabs key is configured; no audio was generated or substituted.");
    const folder = projectFolder(args.projectPath);
    await mkdir(folder, { recursive: true });
    const completed: string[] = [];
    const failed: Array<{ fileName: string; message: string }> = [];
    for (const job of args.jobs) {
      try { completed.push(await synthesizeOne({ ...job, folder, apiKey })); }
      catch (error) { failed.push({ fileName: job.outputFileName, message: error instanceof Error ? error.message : String(error) }); }
    }
    return ok({ projectPath: folder, completed, failed, note: "Finite batch complete. Use elevenlabs_status or elevenlabs_wait_for_assets for the handoff check." }, `ElevenLabs batch complete: ${completed.length} generated, ${failed.length} failed.`);
  }));

  server.registerTool("elevenlabs_wait_for_assets", {
    title: "Wait for ElevenLabs Voice Assets",
    description: "Perform one immediate check or a bounded wait for expected MP3/WAV files. It stops automatically.",
    inputSchema: waitInputSchema,
    outputSchema: waitOutputSchema,
  }, handler<{ projectPath: string; expectedFiles: string[]; timeoutMs: number; pollIntervalMs: number }>("elevenlabs_wait_for_assets", async (args) => {
    const folder = projectFolder(args.projectPath);
    const started = Date.now();
    let presentFiles: string[] = [];
    let missingFiles: string[] = [];
    do {
      const checks = await Promise.all(args.expectedFiles.map(async (fileName) => {
        const candidate = resolveInsideRoot(path.join(folder, fileName), "expectedFiles");
        try { await access(candidate); return { fileName, present: true }; }
        catch { return { fileName, present: false }; }
      }));
      presentFiles = checks.filter((item) => item.present).map((item) => item.fileName);
      missingFiles = checks.filter((item) => !item.present).map((item) => item.fileName);
      if (missingFiles.length === 0 || Date.now() - started >= args.timeoutMs) break;
      await new Promise((resolve) => setTimeout(resolve, args.pollIntervalMs));
    } while (true);
    const waitedMs = Date.now() - started;
    const result = {
      projectPath: folder,
      ready: missingFiles.length === 0,
      presentFiles,
      missingFiles,
      waitedMs,
      note: missingFiles.length === 0 ? "All expected assets are present." : "Bounded wait ended; no permanent watcher remains active.",
    };
    return ok(result, JSON.stringify(result, null, 2));
  }));
}
