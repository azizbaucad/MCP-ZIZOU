import { browserService } from "./dist/services/browserService.js";
import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

const OUT = path.join(process.cwd(), ".codex-bridge");
await mkdir(OUT, { recursive: true });

const PROBE = `(() => {
  const round = (r) => ({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) });
  const maxw = (cls) => { const i = cls.indexOf("max-w-"); if (i < 0) return ""; return cls.slice(i).split(" ")[0]; };
  const isBand = (d) => (d.className || "").includes("mx-auto") && (d.className || "").includes("max-w-");
  const bands = [...document.querySelectorAll("div")].filter(isBand).map((d) => ({ maxw: maxw(d.className || ""), grid: (d.className || "").includes("grid"), box: round(d.getBoundingClientRect()) }));
  const form = document.querySelector("form");
  const aside = document.querySelector("aside");
  const empty = [...document.querySelectorAll("*")].find((e) => { const t = e.textContent || ""; return (t.includes("Rien de construit") || t.includes("Nothing built")) && e.children.length <= 2; });
  return {
    viewport: window.innerWidth,
    asideCount: document.querySelectorAll("aside").length,
    elementsRail: aside ? { cls: (aside.className || "").slice(0, 60), box: round(aside.getBoundingClientRect()), label: (aside.textContent || "").slice(0, 40) } : null,
    promptForm: form ? round(form.getBoundingClientRect()) : null,
    emptyState: empty ? round(empty.getBoundingClientRect()) : null,
    bands,
  };
})()`;

try {
  const page = await browserService.navigate("http://localhost:3001/studio");
  const layout = await browserService.evaluate(PROBE);

  // The prompt band and the result band are the two stacked content bands
  // (same max-w grid container). Alignment = their left/right edges should match.
  const contentBands = layout.bands.filter((b) => b.grid).sort((a, b) => a.box.top - b.box.top);
  const promptBand = contentBands[0];
  const resultBand = contentBands[1];
  const alignment =
    promptBand && resultBand
      ? {
          promptBand: promptBand.box,
          resultBand: resultBand.box,
          leftDelta: resultBand.box.left - promptBand.box.left,
          rightDelta: resultBand.box.right - promptBand.box.right,
          note: "prompt vs result content band edge deltas (px); ~0 = aligned",
        }
      : null;

  const shot = await browserService.screenshot({ name: "studio-official", fullPage: true });

  const report = {
    tool: "visual_test (dist build)",
    target: page.url,
    pageStatus: page.status,
    title: page.title,
    timestamp: new Date().toISOString(),
    layout,
    alignment,
    screenshot: shot.path,
    verdict: {
      elementsRailRendered: layout.asideCount > 0,
      elementsRailSideBySide:
        layout.elementsRail && layout.promptForm
          ? layout.promptForm.left >= layout.elementsRail.box.right
          : null,
      promptResultAligned: alignment
        ? Math.abs(alignment.leftDelta) <= 2 && Math.abs(alignment.rightDelta) <= 2
        : null,
    },
  };
  const reportPath = path.join(OUT, "studio-visual-report.json");
  await writeFile(reportPath, JSON.stringify(report, null, 2), "utf8");
  console.log(JSON.stringify(report, null, 2));
  console.log("\nREPORT_PATH:", reportPath);
  console.log("SHOT_PATH:", shot.path);
} catch (e) {
  console.error("ERROR:", e?.stack || e?.message || e);
} finally {
  await browserService.close();
}
