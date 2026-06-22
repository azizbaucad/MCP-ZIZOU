/**
 * OpenAI Responses API backend.
 *
 * This is the primary backend. It uses the modern `responses.create` endpoint
 * with a GPT-5 Codex-capable model. The class implements the `CodexBackend`
 * interface so it is interchangeable with the Codex CLI backend.
 *
 * The higher-level, task-specific helpers (`reviewCode`, `generatePatch`,
 * `runTask`) live in the tool layer; this service intentionally exposes a
 * single low-level `complete()` primitive plus thin convenience wrappers so
 * that prompt engineering stays in one place per tool (Single Responsibility).
 */

import OpenAI from "openai";
import { config } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { BackendError, toMessage, withTimeout } from "../utils/errors.js";
import type {
  CodexBackend,
  CompleteArgs,
  CompletionResult,
  TokenUsage,
} from "../types/index.js";

export class OpenAIService implements CodexBackend {
  readonly name = "openai" as const;
  private client: OpenAI | undefined;

  /** Lazily construct the SDK client so a missing key doesn't crash startup. */
  private getClient(): OpenAI {
    if (!config.openaiApiKey) {
      throw new BackendError("OPENAI_API_KEY is not configured.");
    }
    if (!this.client) {
      this.client = new OpenAI({
        apiKey: config.openaiApiKey,
        ...(config.openaiBaseUrl ? { baseURL: config.openaiBaseUrl } : {}),
        ...(config.openaiOrg ? { organization: config.openaiOrg } : {}),
        ...(config.openaiProject ? { project: config.openaiProject } : {}),
      });
    }
    return this.client;
  }

  /** Available whenever an API key is present. */
  async isAvailable(): Promise<boolean> {
    return Boolean(config.openaiApiKey);
  }

  /**
   * Single completion via the Responses API. Applies a hard timeout and
   * normalizes errors and usage data.
   */
  async complete(args: CompleteArgs): Promise<CompletionResult> {
    const client = this.getClient();
    const started = Date.now();
    const timeoutMs = args.timeoutMs ?? config.requestTimeoutMs;
    const temperature = args.temperature ?? config.openaiTemperature;

    // The Responses API accepts structured input items. We model the system
    // prompt as a "developer" role instruction and the user content as "user".
    const input: OpenAI.Responses.ResponseInput = [];
    if (args.system && args.system.trim() !== "") {
      input.push({
        role: "developer",
        content: [{ type: "input_text", text: args.system }],
      });
    }
    input.push({
      role: "user",
      content: [{ type: "input_text", text: args.prompt }],
    });

    logger.debug("OpenAI request", {
      model: config.openaiModel,
      promptChars: args.prompt.length,
      timeoutMs,
    });

    try {
      const controller = new AbortController();
      const response = await withTimeout(
        client.responses.create(
          {
            model: config.openaiModel,
            input,
            temperature,
            max_output_tokens: config.openaiMaxOutputTokens,
          },
          { signal: controller.signal },
        ),
        timeoutMs,
        `OpenAI(${config.openaiModel})`,
        () => controller.abort(),
      );

      const text = this.extractText(response);
      const durationMs = Date.now() - started;

      logger.debug("OpenAI response", {
        durationMs,
        outputChars: text.length,
      });

      return {
        text,
        backend: this.name,
        model: response.model ?? config.openaiModel,
        usage: this.extractUsage(response),
        durationMs,
      };
    } catch (err) {
      throw new BackendError(`OpenAI request failed: ${toMessage(err)}`);
    }
  }

  /**
   * Extract plain text from a Responses API result. Prefers the convenience
   * `output_text` accessor and falls back to manually walking output items.
   */
  private extractText(response: OpenAI.Responses.Response): string {
    const direct = response.output_text;
    if (direct && direct.trim() !== "") return direct;

    const parts: string[] = [];
    for (const item of response.output ?? []) {
      if (item.type === "message") {
        for (const c of item.content ?? []) {
          if (c.type === "output_text" && c.text) parts.push(c.text);
        }
      }
    }
    return parts.join("\n").trim();
  }

  private extractUsage(
    response: OpenAI.Responses.Response,
  ): TokenUsage | undefined {
    const u = response.usage;
    if (!u) return undefined;
    return {
      inputTokens: u.input_tokens,
      outputTokens: u.output_tokens,
      totalTokens: u.total_tokens,
    };
  }
}
