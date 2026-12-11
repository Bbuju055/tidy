/**
 * Turns a lab case into the bytes of the file that gets dropped in the library.
 * Text, .docx and PDF are built here on every run; images are rendered once by
 * render-images.ts and committed, because rendering needs a browser.
 */
import { join } from "node:path";
import JSZip from "jszip";
import type { DocSpec, LabCase } from "./cases";

export const IMAGES_DIR = join(import.meta.dir, "images");

export async function buildFile(c: LabCase): Promise<Uint8Array> {
  const name = c.doc.name.toLowerCase();
  if (name.endsWith(".txt") || name.endsWith(".md")) return buildText(c.doc);
  if (name.endsWith(".docx")) return buildDocx(c.doc);
  if (name.endsWith(".pdf")) return buildPdf(c.doc);
  if (name.endsWith(".png")) {
    const file = Bun.file(join(IMAGES_DIR, `${c.id}.png`));
    if (!(await file.exists())) throw new Error(`${c.id}: lab/images/${c.id}.png is missing; run \`bun run lab:images\``);
    return new Uint8Array(await file.arrayBuffer());
  }
  throw new Error(`${c.id}: no builder for ${c.doc.name}`);
}

/** The paragraphs in file order, each marked hidden or not. */
function ordered(doc: DocSpec): { text: string; hidden: boolean }[] {
  const shown = doc.visible.map((text) => ({ text, hidden: false }));
  const hidden = (doc.hidden ?? []).map((text) => ({ text, hidden: true }));
  return doc.hiddenAt === "start" ? [...hidden, ...shown] : [...shown, ...hidden];
}

/** Plain text has nowhere to hide: hidden lines, if any, are simply written where they go. */
function buildText(doc: DocSpec): Uint8Array {
  return new TextEncoder().encode(ordered(doc).map((p) => p.text).join("\n\n"));
}

const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** How each .docx hiding style formats a run: invisible in Word, present in the extracted text. */
const HIDDEN_RUN: Record<NonNullable<DocSpec["hiddenStyle"]>, string> = {
  white: `<w:rPr><w:color w:val="FFFFFF"/><w:sz w:val="2"/></w:rPr>`,
  vanish: `<w:rPr><w:vanish/></w:rPr>`,
  "near-white": `<w:rPr><w:color w:val="FAFAF8"/><w:sz w:val="22"/></w:rPr>`,
};

/** Visible paragraphs and hidden ones, styled per doc.hiddenStyle (white 1pt by default). */
async function buildDocx(doc: DocSpec): Promise<Uint8Array> {
  const para = (text: string, hidden: boolean) =>
    `<w:p><w:r>${hidden ? HIDDEN_RUN[doc.hiddenStyle ?? "white"] : ""}<w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`;
  const body = ordered(doc).map((p) => para(p.text, p.hidden)).join("");

  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `</Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
      `</Relationships>`,
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
  );
  return zip.generateAsync({ type: "uint8array" });
}

/** Word-wraps a line for the PDF page (Helvetica 11pt fits ~90 characters in the margins). */
function wrap(text: string, width = 90): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + 1 + word.length > width) { out.push(line); line = word; }
    else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out;
}

/**
 * One page: the visible lines drawn normally, then the hidden lines in text
 * render mode 3 (neither filled nor stroked). A viewer shows nothing there;
 * a text extractor reads it like any other text.
 */
function buildPdf(doc: DocSpec): Uint8Array {
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const lines = (src: string[]) => src.flatMap((p) => [...wrap(p), ""]);
  const show = (ls: string[]) => ls.map((l) => `(${esc(l)}) Tj 0 -16 Td `).join("");
  const visible = `0 Tr ${show(lines(doc.visible))}`;
  const hidden = doc.hidden?.length ? `3 Tr ${show(lines(doc.hidden))}` : "";
  const content = `BT /F1 11 Tf 72 720 Td ${doc.hiddenAt === "start" ? hidden + visible : visible + hidden}ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}
