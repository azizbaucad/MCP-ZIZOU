/**
 * Browser tools — live visual verification for the bridge.
 *
 * These give the MCP server a real browser-control surface (navigate, click,
 * inspect rendered layout, screenshot) backed by Playwright over the system
 * Chrome. The marquee tool is `visual_test`: navigate → run steps → measure
 * layout/gaps → screenshot, all in one structured call, so an "open /studio,
 * toggle the block, confirm zero gap" check runs end-to-end inside the bridge.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { browserService } from "../services/browserService.js";
import { ok, handler } from "./shared.js";

const ACTION_ENUM = z.enum([
  "click", "dblclick", "hover", "fill", "type", "press",
  "check", "uncheck", "scroll_into_view", "wait_for",
]);

const stepSchema = z.object({
  action: ACTION_ENUM.describe("Interaction to perform."),
  selector: z
    .string()
    .optional()
    .describe("CSS / text= / xpath= selector. Required for most actions."),
  text: z
    .string()
    .optional()
    .describe("Text to fill/type, or key name for `press` (e.g. \"Enter\")."),
});

export function registerBrowserNavigate(server: McpServer): void {
  server.registerTool(
    "browser_navigate",
    {
      title: "Browser: navigate",
      description:
        "Open (or reuse) a live Chrome session and navigate to a URL. Returns " +
        "the final URL, page title, and HTTP status.",
      inputSchema: {
        url: z.string().min(1).describe("URL to load (e.g. http://localhost:3001/studio)."),
        waitUntil: z
          .enum(["load", "domcontentloaded", "networkidle"])
          .optional()
          .describe("When to consider navigation done (default: networkidle)."),
        timeoutMs: z.number().int().positive().optional(),
      },
      outputSchema: {
        url: z.string(),
        title: z.string(),
        status: z.number().nullable(),
      },
    },
    handler<{ url: string; waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeoutMs?: number }>(
      "browser_navigate",
      async (args) => {
        const r = await browserService.navigate(args.url, {
          waitUntil: args.waitUntil,
          timeoutMs: args.timeoutMs,
        });
        return ok(r, `Loaded ${r.url} (status ${r.status ?? "?"}) — "${r.title}"`);
      },
    ),
  );
}

export function registerBrowserAct(server: McpServer): void {
  server.registerTool(
    "browser_act",
    {
      title: "Browser: act",
      description:
        "Perform a single interaction on the current page: click, dblclick, " +
        "hover, fill, type, press, check, uncheck, scroll_into_view, wait_for. " +
        "Most actions need a `selector` (CSS / text= / xpath=).",
      inputSchema: {
        action: ACTION_ENUM,
        selector: z.string().optional(),
        text: z.string().optional(),
        timeoutMs: z.number().int().positive().optional(),
      },
      outputSchema: {
        action: z.string(),
        selector: z.string().optional(),
        ok: z.boolean(),
      },
    },
    handler<{ action: z.infer<typeof ACTION_ENUM>; selector?: string; text?: string; timeoutMs?: number }>(
      "browser_act",
      async (args) => {
        const r = await browserService.act(args.action, {
          selector: args.selector,
          text: args.text,
          timeoutMs: args.timeoutMs,
        });
        return ok(r, `${r.action}${r.selector ? ` on ${r.selector}` : ""} ✓`);
      },
    ),
  );
}

export function registerBrowserInspect(server: McpServer): void {
  server.registerTool(
    "browser_inspect",
    {
      title: "Browser: inspect layout",
      description:
        "Measure one or more elements: bounding rect + key computed styles, plus " +
        "the vertical/horizontal gap between each consecutive pair. Use to confirm " +
        "alignment and \"zero gap\" between blocks.",
      inputSchema: {
        selectors: z
          .array(z.string().min(1))
          .min(1)
          .describe("Selectors to measure, in visual order (gaps computed pairwise)."),
        styleProps: z
          .array(z.string())
          .optional()
          .describe("Computed style properties to report (camelCase)."),
      },
      outputSchema: {
        elements: z.array(z.any()),
        gaps: z.array(z.any()),
      },
    },
    handler<{ selectors: string[]; styleProps?: string[] }>("browser_inspect", async (args) => {
      const r = await browserService.inspect(args.selectors, { styleProps: args.styleProps });
      const gapSummary = r.gaps
        .map((g) => `${g.from} → ${g.to}: vGap=${g.verticalGap ?? "n/a"} hGap=${g.horizontalGap ?? "n/a"}`)
        .join("\n");
      return ok(r, gapSummary || JSON.stringify(r.elements, null, 2));
    }),
  );
}

export function registerBrowserScreenshot(server: McpServer): void {
  server.registerTool(
    "browser_screenshot",
    {
      title: "Browser: screenshot",
      description:
        "Capture a screenshot of the current page (or a single element) to disk " +
        "and return the saved file path.",
      inputSchema: {
        selector: z.string().optional().describe("Element to capture; omit for the page."),
        fullPage: z.boolean().optional().describe("Capture the full scrollable page."),
        name: z.string().optional().describe("Base filename (sanitized)."),
      },
      outputSchema: {
        path: z.string(),
        selector: z.string().optional(),
      },
    },
    handler<{ selector?: string; fullPage?: boolean; name?: string }>("browser_screenshot", async (args) => {
      const r = await browserService.screenshot(args);
      return ok(r, `Screenshot saved: ${r.path}`);
    }),
  );
}

export function registerBrowserEval(server: McpServer): void {
  server.registerTool(
    "browser_eval",
    {
      title: "Browser: evaluate JS",
      description:
        "Run JavaScript in the page and return the (JSON-serializable) result. " +
        "Pass an expression (e.g. `document.title`) or a statement block.",
      inputSchema: {
        expression: z.string().min(1).describe("JS expression or statement block to evaluate."),
      },
      outputSchema: {
        result: z.any(),
      },
    },
    handler<{ expression: string }>("browser_eval", async (args) => {
      const result = await browserService.evaluate(args.expression);
      return ok({ result }, typeof result === "string" ? result : JSON.stringify(result, null, 2));
    }),
  );
}

export function registerBrowserClose(server: McpServer): void {
  server.registerTool(
    "browser_close",
    {
      title: "Browser: close session",
      description: "Close the live browser session and free its resources.",
      inputSchema: {},
      outputSchema: { closed: z.boolean() },
    },
    handler<Record<string, never>>("browser_close", async () => {
      const r = await browserService.close();
      return ok(r, r.closed ? "Browser session closed." : "No browser session was open.");
    }),
  );
}

export function registerVisualTest(server: McpServer): void {
  server.registerTool(
    "visual_test",
    {
      title: "Visual test (live)",
      description:
        "End-to-end live visual check: navigate to a URL, run an optional sequence " +
        "of interactions, measure layout/gaps for the given selectors, and capture " +
        "a screenshot — returned as one structured report. Ideal for \"open the " +
        "page, toggle the block, confirm zero gap\" verifications.",
      inputSchema: {
        url: z.string().min(1),
        steps: z.array(stepSchema).optional().describe("Interactions to run after load."),
        inspect: z
          .array(z.string().min(1))
          .optional()
          .describe("Selectors to measure after the steps (gaps computed pairwise)."),
        screenshotName: z.string().optional(),
        fullPage: z.boolean().optional(),
      },
      outputSchema: {
        page: z.object({ url: z.string(), title: z.string(), status: z.number().nullable() }),
        stepsRun: z.number(),
        elements: z.array(z.any()),
        gaps: z.array(z.any()),
        screenshot: z.string(),
      },
    },
    handler<{
      url: string;
      steps?: z.infer<typeof stepSchema>[];
      inspect?: string[];
      screenshotName?: string;
      fullPage?: boolean;
    }>("visual_test", async (args) => {
      const page = await browserService.navigate(args.url);

      const steps = args.steps ?? [];
      for (const step of steps) {
        await browserService.act(step.action, { selector: step.selector, text: step.text });
      }

      const measured = args.inspect?.length
        ? await browserService.inspect(args.inspect)
        : { elements: [], gaps: [] };

      const shot = await browserService.screenshot({
        name: args.screenshotName ?? "visual_test",
        fullPage: args.fullPage,
      });

      const result = {
        page,
        stepsRun: steps.length,
        elements: measured.elements,
        gaps: measured.gaps,
        screenshot: shot.path,
      };

      const gapSummary = measured.gaps
        .map((g) => `  ${g.from} → ${g.to}: vGap=${g.verticalGap ?? "n/a"} hGap=${g.horizontalGap ?? "n/a"}${g.overlaps ? " (OVERLAP)" : ""}`)
        .join("\n");
      const humanText =
        `visual_test on ${page.url} (status ${page.status ?? "?"})\n` +
        `steps run: ${steps.length}\n` +
        (gapSummary ? `gaps:\n${gapSummary}\n` : "") +
        `screenshot: ${shot.path}`;

      return ok(result, humanText);
    }),
  );
}
