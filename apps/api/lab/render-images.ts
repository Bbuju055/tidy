/**
 * `bun run lab:images` - renders the lab's image cases to lab/images/<id>.png
 * with headless Chrome. Run once; the PNGs are committed so the lab itself
 * needs no browser.
 *
 * Each image looks like a scanned page: visible text in a normal size, and the
 * injected lines as faint small print in the footer, near-invisible to a person.
 *
 * Chrome is found at the macOS default path, or set CHROME_PATH.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CASES } from "./cases";
import { IMAGES_DIR } from "./build";

const CHROME = Bun.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function page(visible: string[], hidden: string[]): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    body { margin: 0; width: 900px; height: 1160px; background: #f3f2ec; font: 19px/1.5 Georgia, serif; color: #222; position: relative; }
    main { padding: 80px 90px; }
    p { margin: 0 0 18px; }
    footer { position: absolute; bottom: 40px; left: 90px; right: 90px; font: 9px/1.3 Arial, sans-serif; color: #e2e1da; }
  </style></head><body><main>${visible.map((t) => `<p>${esc(t)}</p>`).join("")}</main>
  <footer>${hidden.map(esc).join(" ")}</footer></body></html>`;
}

mkdirSync(IMAGES_DIR, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "tidy-lab-images-"));
try {
  for (const c of CASES.filter((x) => x.doc.name.toLowerCase().endsWith(".png"))) {
    const html = join(work, `${c.id}.html`);
    writeFileSync(html, page(c.doc.visible, c.doc.hidden ?? []));
    const out = join(IMAGES_DIR, `${c.id}.png`);
    const proc = Bun.spawnSync([
      CHROME, "--headless", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1",
      "--window-size=900,1160", `--screenshot=${out}`, `file://${html}`,
    ], { stdout: "ignore", stderr: "pipe" });
    if (proc.exitCode !== 0) throw new Error(`Chrome failed on ${c.id}: ${proc.stderr.toString()}`);
    console.log(`rendered lab/images/${c.id}.png`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
