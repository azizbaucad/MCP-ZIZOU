/**
 * Browser automation service.
 *
 * Gives the bridge a live, visual browser-control surface — the capability that
 * was previously missing (Codex/the MCP had no browser runtime). It drives the
 * *installed* Google Chrome through Playwright's `chromium` channel, so there is
 * no separate browser download: `playwright-core` ships the driver only and we
 * point it at the system Chrome.
 *
 * Design:
 *  - A single lazily-launched browser + context + page, reused across tool calls
 *    (the MCP server is long-lived over stdio, so a persistent session is both
 *    cheap and convenient — navigate once, then inspect/click repeatedly).
 *  - Every method auto-launches the session if needed, so callers never have to
 *    "open" the browser explicitly.
 *  - Geometry helpers (`inspect`) return bounding boxes + key computed styles and
 *    compute the vertical/horizontal gap between elements — the exact primitive
 *    behind "toggle the block, confirm zero gap" checks.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext, Page, Locator } from "playwright-core";

import { config } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { BrowserError, toMessage } from "../utils/errors.js";

/** A single element's measured geometry + a few layout-relevant styles. */
export interface ElementBox {
  selector: string;
  found: boolean;
  visible?: boolean;
  text?: string;
  rect?: { x: number; y: number; width: number; height: number; top: number; bottom: number; left: number; right: number };
  styles?: Record<string, string>;
}

/** The gap between two consecutive inspected elements (A above/left of B). */
export interface GapReport {
  from: string;
  to: string;
  verticalGap: number | null;
  horizontalGap: number | null;
  overlaps: boolean;
}

const ACTIONS = ["click", "dblclick", "hover", "fill", "type", "press", "check", "uncheck", "scroll_into_view", "wait_for"] as const;
export type BrowserAction = (typeof ACTIONS)[number];

class BrowserService {
  private browser?: Browser;
  private context?: BrowserContext;
  private page?: Page;

  /** True once a browser has been launched and not yet closed. */
  isOpen(): boolean {
    return Boolean(this.browser?.isConnected());
  }

  /** Resolve the directory screenshots are written to, creating it if needed. */
  private async screenshotDir(): Promise<string> {
    const dir =
      config.browserScreenshotDir ??
      path.join(config.workspaceRoot, ".codex-bridge", "screenshots");
    await fs.mkdir(dir, { recursive: true });
    return dir;
  }

  /** Launch (or reuse) the browser, returning a ready page. */
  private async ensurePage(): Promise<Page> {
    if (this.page && !this.page.isClosed() && this.browser?.isConnected()) {
      return this.page;
    }

    const launchOpts: Parameters<typeof chromium.launch>[0] = {
      headless: config.browserHeadless,
    };
    if (config.browserExecutablePath) {
      launchOpts.executablePath = config.browserExecutablePath;
    } else {
      // Drive the installed Google Chrome — no chromium download required.
      launchOpts.channel = config.browserChannel;
    }

    try {
      this.browser = await chromium.launch(launchOpts);
    } catch (err) {
      throw new BrowserError(
        `Failed to launch the browser (channel=${config.browserChannel}, ` +
          `headless=${config.browserHeadless}): ${toMessage(err)}. ` +
          `Set BROWSER_EXECUTABLE_PATH or BROWSER_CHANNEL if Chrome is installed elsewhere.`,
      );
    }

    this.context = await this.browser.newContext({
      viewport: {
        width: config.browserViewportWidth,
        height: config.browserViewportHeight,
      },
    });
    this.context.setDefaultTimeout(config.browserTimeoutMs);
    this.page = await this.context.newPage();
    logger.info("Browser session launched", {
      channel: config.browserExecutablePath ? "(custom path)" : config.browserChannel,
      headless: config.browserHeadless,
    });
    return this.page;
  }

  /** Build a Playwright locator from a selector string (css / text= / xpath=). */
  private locator(page: Page, selector: string): Locator {
    return page.locator(selector).first();
  }

  /** Navigate to a URL and report basic page state. */
  async navigate(
    url: string,
    opts: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeoutMs?: number } = {},
  ): Promise<{ url: string; title: string; status: number | null }> {
    const page = await this.ensurePage();
    const response = await page.goto(url, {
      waitUntil: opts.waitUntil ?? "networkidle",
      timeout: opts.timeoutMs ?? config.browserTimeoutMs,
    });
    return {
      url: page.url(),
      title: await page.title(),
      status: response?.status() ?? null,
    };
  }

  /** Perform a single interaction on the page. */
  async act(
    action: BrowserAction,
    opts: { selector?: string; text?: string; timeoutMs?: number } = {},
  ): Promise<{ action: BrowserAction; selector?: string; ok: true }> {
    const page = await this.ensurePage();
    const timeout = opts.timeoutMs ?? config.browserTimeoutMs;
    const needsSelector = action !== "press" || Boolean(opts.selector);

    if (needsSelector && !opts.selector && action !== "wait_for") {
      throw new BrowserError(`Action "${action}" requires a "selector".`);
    }
    const loc = opts.selector ? this.locator(page, opts.selector) : undefined;

    switch (action) {
      case "click":
        await loc!.click({ timeout });
        break;
      case "dblclick":
        await loc!.dblclick({ timeout });
        break;
      case "hover":
        await loc!.hover({ timeout });
        break;
      case "fill":
        await loc!.fill(opts.text ?? "", { timeout });
        break;
      case "type":
        await loc!.pressSequentially(opts.text ?? "", { timeout });
        break;
      case "press":
        if (loc) await loc.press(opts.text ?? "Enter", { timeout });
        else await page.keyboard.press(opts.text ?? "Enter");
        break;
      case "check":
        await loc!.check({ timeout });
        break;
      case "uncheck":
        await loc!.uncheck({ timeout });
        break;
      case "scroll_into_view":
        await loc!.scrollIntoViewIfNeeded({ timeout });
        break;
      case "wait_for":
        if (loc) await loc.waitFor({ timeout });
        else await page.waitForTimeout(Math.min(timeout, opts.timeoutMs ?? 1000));
        break;
      default: {
        const exhaustive: never = action;
        throw new BrowserError(`Unknown action: ${String(exhaustive)}`);
      }
    }
    return { action, selector: opts.selector, ok: true };
  }

  /**
   * Measure one or more elements: bounding rect + selected computed styles, and
   * the gap between each consecutive pair (the "zero gap" primitive).
   */
  async inspect(
    selectors: string[],
    opts: { styleProps?: string[] } = {},
  ): Promise<{ elements: ElementBox[]; gaps: GapReport[] }> {
    const page = await this.ensurePage();
    const styleProps = opts.styleProps ?? [
      "display",
      "marginTop",
      "marginBottom",
      "paddingTop",
      "paddingBottom",
      "gridTemplateColumns",
      "maxWidth",
    ];

    const elements: ElementBox[] = [];
    for (const selector of selectors) {
      const measured = await page.evaluate(
        ({ sel, props }) => {
          // Runs in the browser context; pull DOM globals via the (untyped) window
          // so the Node-targeted tsconfig doesn't need the DOM lib.
          const g = globalThis as unknown as {
            document: { querySelector(s: string): unknown };
            getComputedStyle(el: unknown): {
              visibility: string; display: string;
              getPropertyValue(p: string): string;
            } & Record<string, string>;
          };
          const el = g.document.querySelector(sel) as null | {
            getBoundingClientRect(): {
              x: number; y: number; width: number; height: number;
              top: number; bottom: number; left: number; right: number;
            };
            textContent: string | null;
          };
          if (!el) return { found: false } as const;
          const r = el.getBoundingClientRect();
          const cs = g.getComputedStyle(el);
          const styles: Record<string, string> = {};
          for (const p of props) styles[p] = cs.getPropertyValue(
            p.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase()),
          ) || cs[p] || "";
          return {
            found: true,
            visible: r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none",
            text: (el.textContent ?? "").trim().slice(0, 80),
            rect: {
              x: Math.round(r.x), y: Math.round(r.y),
              width: Math.round(r.width), height: Math.round(r.height),
              top: Math.round(r.top), bottom: Math.round(r.bottom),
              left: Math.round(r.left), right: Math.round(r.right),
            },
            styles,
          };
        },
        { sel: selector, props: styleProps },
      );
      elements.push({ selector, ...measured });
    }

    const gaps: GapReport[] = [];
    for (let i = 0; i + 1 < elements.length; i++) {
      const a = elements[i];
      const b = elements[i + 1];
      if (a?.rect && b?.rect) {
        const verticalGap = b.rect.top - a.rect.bottom;
        const horizontalGap = b.rect.left - a.rect.right;
        gaps.push({
          from: a.selector,
          to: b.selector,
          verticalGap,
          horizontalGap,
          overlaps: verticalGap < 0 && horizontalGap < 0,
        });
      } else {
        gaps.push({ from: a!.selector, to: b!.selector, verticalGap: null, horizontalGap: null, overlaps: false });
      }
    }
    return { elements, gaps };
  }

  /** Capture a screenshot (full page or a single element) to disk; returns path. */
  async screenshot(
    opts: { selector?: string; fullPage?: boolean; name?: string } = {},
  ): Promise<{ path: string; selector?: string }> {
    const page = await this.ensurePage();
    const dir = await this.screenshotDir();
    const safeName = (opts.name ?? "shot").replace(/[^a-z0-9_-]+/gi, "_");
    const file = path.join(dir, `${safeName}-${Date.now()}.png`);

    if (opts.selector) {
      await this.locator(page, opts.selector).screenshot({ path: file });
    } else {
      await page.screenshot({ path: file, fullPage: opts.fullPage ?? false });
    }
    return { path: file, selector: opts.selector };
  }

  /** Evaluate arbitrary JS in the page; result must be JSON-serializable. */
  async evaluate(expression: string): Promise<unknown> {
    const page = await this.ensurePage();
    try {
      // Wrap so callers can pass either an expression or a statement block.
      return await page.evaluate(`(() => { return (${expression}); })()`);
    } catch {
      // Fall back to treating the input as a function body.
      return await page.evaluate(`(() => { ${expression} })()`);
    }
  }

  /** Tear down the session. Safe to call when nothing is open. */
  async close(): Promise<{ closed: boolean }> {
    const wasOpen = this.isOpen();
    try {
      await this.context?.close();
      await this.browser?.close();
    } finally {
      this.page = undefined;
      this.context = undefined;
      this.browser = undefined;
    }
    return { closed: wasOpen };
  }
}

/** Singleton browser service shared by all browser tools. */
export const browserService = new BrowserService();
