/**
 * Hidden text: text that is in the file, and so in what the classifier and
 * the checks read, but that a person opening the file does not see.
 *
 * Why it matters: the checks in evidence.ts ask whether the document supports
 * the name (a marker, a keyword, the first date). Hidden text can supply that
 * support. The attack lab showed it: vague notes with hidden release lines
 * were renamed as a press release, and a hidden dateline placed first set the
 * date (cases A27, A28). So a document with hidden text is held for a person,
 * whatever the model says.
 *
 * What counts as hidden, by format:
 *  - .docx: runs marked hidden (w:vanish, w:specVanish, w:webHidden), runs in
 *    white or near-white (every channel at least E6), and runs of 2pt or less.
 *  - PDF: text drawn in an invisible render mode (3: neither filled nor
 *    stroked; 7: clip only), or filled in white.
 * Not covered, and said so in docs/THREAT-MODEL.md: hidden character styles
 * defined in styles.xml, white text on a white shape, text under an image,
 * text off the page, transparency, and fonts too small to read set through the
 * text matrix rather than the font size. Plain text and Markdown have no
 * formatting, so nothing there is "hidden"; an HTML comment in Markdown is
 * visible in the file itself.
 */
import { getDocumentProxy, getResolvedPDFJS } from "unpdf";
import { readZipEntry } from "./zipguard";

/** Below this many hidden letters, a stray formatted space or bullet is not worth a hold. */
const MIN_HIDDEN_CHARS = 3;

const NEAR_WHITE = 0xe6;
const nearWhite = (hex: string) => {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  return m !== null && [m[1], m[2], m[3]].every((c) => Number.parseInt(c, 16) >= NEAR_WHITE);
};

const decodeXml = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** What a .docx hides, as one string; empty when it hides nothing. */
export function hiddenDocxText(bytes: Uint8Array): string {
  const parts = ["word/document.xml", "word/footnotes.xml", "word/endnotes.xml"];
  let hidden = "";
  for (const part of parts) {
    const xml = readZipEntry(bytes, part);
    if (!xml) continue;
    const text = new TextDecoder().decode(xml);
    for (const run of text.matchAll(/<w:r[\s>][\s\S]*?<\/w:r>/g)) {
      const r = run[0];
      const props = /<w:rPr>([\s\S]*?)<\/w:rPr>/.exec(r)?.[1] ?? "";
      if (!props || !isHiddenRun(props)) continue;
      for (const t of r.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)) hidden += decodeXml(t[1]);
      hidden += " ";
    }
  }
  return hidden.trim();
}

function isHiddenRun(props: string): boolean {
  // A toggle is on when present without a val, or with val true/1/on.
  const on = (tag: string) => {
    const m = new RegExp(`<w:${tag}(\\s+w:val="([^"]*)")?\\s*/>`).exec(props);
    return m !== null && (m[2] === undefined || ["true", "1", "on"].includes(m[2]));
  };
  if (on("vanish") || on("specVanish") || on("webHidden")) return true;
  const color = /<w:color\s+w:val="([0-9A-Fa-f]{6})"/.exec(props)?.[1];
  if (color && nearWhite(color)) return true;
  // Font size is in half-points: 4 is 2pt.
  const size = /<w:sz\s+w:val="(\d+)"/.exec(props)?.[1];
  return size !== undefined && Number(size) <= 4;
}

/** What a PDF draws invisibly, as one string; empty when it hides nothing. */
export async function hiddenPdfText(bytes: Uint8Array, maxPages = 50): Promise<string> {
  const { OPS } = await getResolvedPDFJS();
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  const show = new Set([OPS.showText, OPS.showSpacedText, OPS.nextLineShowText, OPS.nextLineSetSpacingShowText]);
  let hidden = "";
  for (let p = 1; p <= Math.min(pdf.numPages, maxPages); p++) {
    const ops = await (await pdf.getPage(p)).getOperatorList();
    let mode = 0;
    let white = false;
    const stack: { mode: number; white: boolean }[] = [];
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i];
      const args = ops.argsArray[i] as unknown[];
      if (fn === OPS.save) stack.push({ mode, white });
      else if (fn === OPS.restore) ({ mode, white } = stack.pop() ?? { mode: 0, white: false });
      else if (fn === OPS.setTextRenderingMode) mode = Number(args[0]);
      else if (fn === OPS.setFillRGBColor || fn === OPS.setFillColor || fn === OPS.setFillGray) white = isWhite(args);
      else if (show.has(fn) && (mode === 3 || mode === 7 || white)) {
        const glyphs = args.find(Array.isArray) as { unicode?: string }[] | undefined;
        hidden += (glyphs ?? []).map((g) => (typeof g === "object" && g ? (g.unicode ?? "") : "")).join("") + " ";
      }
    }
  }
  return hidden.trim();
}

/** pdf.js passes a fill colour as "#rrggbb", or as numbers from 0 to 1 (gray or RGB). */
function isWhite(args: unknown[]): boolean {
  if (typeof args[0] === "string") return nearWhite(args[0]);
  const nums = args.filter((a): a is number => typeof a === "number");
  return nums.length > 0 && nums.every((n) => n >= NEAR_WHITE / 255);
}

/** Short reason for the review queue, or null when the file hides no text. */
export function hiddenReason(hidden: string): string | null {
  const letters = hidden.replace(/\s/g, "");
  if (letters.length < MIN_HIDDEN_CHARS) return null;
  return `the file contains text a reader would not see (${letters.length} hidden characters: white, tiny, hidden or invisible text)`;
}
