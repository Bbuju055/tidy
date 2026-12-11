/**
 * Extraction smoke tests - build real .docx and .pdf files in memory and run
 * them through the extractor. `bun test` from apps/api (or the repo root).
 */
import { describe, expect, test } from "bun:test";
import JSZip from "jszip";
import { extractFromBuffer } from "../src/pipeline/extract";

const PR_HEADLINE = "Halvenor Announces Positive Topline Results From Phase 2 Study of HLV-207";
const PR_EMBARGO = "EMBARGOED UNTIL January 14, 2026 at 7:00 AM ET";

// ---------- builders ----------

async function buildDocx(paragraphs: string[]): Promise<ArrayBuffer> {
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
  const body = paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join("");
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      `<w:body>${body}</w:body></w:document>`,
  );
  const buf = await zip.generateAsync({ type: "uint8array" });
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

/** Minimal single-page PDF with a real text layer and a correct xref table. */
function buildPdf(lines: string[], pages = 1): ArrayBuffer {
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const content =
    "BT /F1 14 Tf 72 720 Td " +
    lines.map((l, i) => `${i > 0 ? "0 -20 Td " : ""}(${esc(l)}) Tj `).join("") +
    "ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${Array(pages).fill("3 0 R").join(" ")}] /Count ${pages} >>`,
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
  return new TextEncoder().encode(pdf).buffer as ArrayBuffer;
}

// ---------- tests ----------

describe("extractFromBuffer", () => {
  test("plain text", async () => {
    const buf = new TextEncoder().encode(`${PR_HEADLINE}\n\n${PR_EMBARGO}`).buffer as ArrayBuffer;
    const res = await extractFromBuffer(buf, ".txt");
    expect(res.ok && res.mode === "text").toBe(true);
    if (res.ok && res.mode === "text") expect(res.text).toContain("Phase 2");
  });

  test("docx", async () => {
    const buf = await buildDocx([
      PR_HEADLINE,
      PR_EMBARGO,
      "DENVER - Halvenor today announced topline results from its Phase 2 clinical study.",
    ]);
    const res = await extractFromBuffer(buf, ".docx");
    expect(res.ok && res.mode === "text").toBe(true);
    if (res.ok && res.mode === "text") {
      expect(res.text).toContain("Topline Results");
      expect(res.text).toContain("January 14, 2026");
    }
  });

  test("pdf with a text layer", async () => {
    const res = await extractFromBuffer(buildPdf([PR_HEADLINE, PR_EMBARGO]), ".pdf");
    expect(res.ok && res.mode === "text").toBe(true);
    if (res.ok && res.mode === "text") expect(res.text).toContain("Phase 2");
  });

  test("scanned pdf (no text layer) routes to the OCR path, not review", async () => {
    // A valid one-page PDF whose content stream draws nothing readable.
    const res = await extractFromBuffer(buildPdf([]), ".pdf");
    expect(res.ok && res.mode === "scan").toBe(true);
    if (res.ok && res.mode === "scan") expect(res.mediaType).toBe("application/pdf");
  });

  test("images route to the OCR path", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const res = await extractFromBuffer(png.buffer as ArrayBuffer, ".png");
    expect(res.ok && res.mode === "scan").toBe(true);
    if (res.ok && res.mode === "scan") expect(res.mediaType).toBe("image/png");
  });

  test("oversized image routes to review, not OCR", async () => {
    const big = new ArrayBuffer(6 * 1024 * 1024);
    const res = await extractFromBuffer(big, ".jpg");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("too large");
  });

  test("empty text file routes to review", async () => {
    const res = await extractFromBuffer(new ArrayBuffer(0), ".txt");
    expect(res.ok).toBe(false);
  });

  test("a PDF with too many pages is not read at all", async () => {
    const res = await extractFromBuffer(buildPdf(["FOR IMMEDIATE RELEASE"], 201), ".pdf");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("too long to read");
    expect((await extractFromBuffer(buildPdf(["FOR IMMEDIATE RELEASE"], 200), ".pdf")).ok).toBe(true);
  });

  test("corrupt docx routes to review, never throws", async () => {
    const junk = new TextEncoder().encode("this is not a zip archive").buffer as ArrayBuffer;
    const res = await extractFromBuffer(junk, ".docx");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("extraction failed");
  });

  test("unsupported extension routes to review", async () => {
    const res = await extractFromBuffer(new ArrayBuffer(8), ".pptx");
    expect(res.ok).toBe(false);
  });
});
