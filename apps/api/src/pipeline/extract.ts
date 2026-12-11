/**
 * Fetch + extract.
 *
 * Policy: extract "just enough" text (headline, first
 * paragraphs, dateline). Documents with no text layer (scans, images) aren't
 * rejected anymore - they come back as mode:"scan" and flow to the OCR path
 * (Claude vision or Mistral OCR, per OCR_PROVIDER). Anything unreadable still
 * routes to the review queue instead of being renamed on a guess.
 */
import mammoth from "mammoth";
import { extractText as unpdfExtract, getDocumentProxy } from "unpdf";
import type { Source, SourceItem } from "../sources/types";
import { extensionOf } from "./sanitize";
import { zipTooBig } from "./zipguard";
import { hiddenDocxText, hiddenPdfText, hiddenReason } from "./hidden";

/** Cap what we send to the classifier - "enough text", not the whole document. */
const MAX_CHARS = 8_000;
/** Cost/size guards for the vision-OCR path. */
const MAX_SCAN_PAGES = 20;
const MAX_PDF_BYTES = 15 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Never download more than this; nothing we can read is bigger. */
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
/**
 * Parser guards: a .docx may unzip to at most this much (real ones are a few MB),
 * and a PDF with more pages than this is not parsed at all (the text sent to the
 * model is cut to MAX_CHARS anyway, so a long document gains nothing).
 */
const MAX_DOCX_UNZIPPED_BYTES = 64 * 1024 * 1024;
const MAX_DOCX_PARTS = 2_000;
const MAX_PDF_PAGES = 200;

const SUPPORTED_EXTENSIONS = new Set([".txt", ".md", ".docx", ".pdf", ".png", ".jpg", ".jpeg"]);

export type ScanMediaType = "application/pdf" | "image/png" | "image/jpeg";

export type ExtractResult =
  /** hidden: why the file is held for hidden text (see hidden.ts), or null when it hides none. */
  | { ok: true; mode: "text"; text: string; hidden: string | null }
  | { ok: true; mode: "scan"; mediaType: ScanMediaType; data: Uint8Array }
  | { ok: false; reason: string };

export async function extractText(source: Source, item: SourceItem): Promise<ExtractResult> {
  // Cheap checks BEFORE the download: never pull bytes we can't use.
  const ext = extensionOf(item.name);
  const sizeBytes = item.size;
  if (!SUPPORTED_EXTENSIONS.has(ext)) {
    return { ok: false, reason: `unsupported file type "${ext || "none"}"` };
  }
  if (sizeBytes && sizeBytes > MAX_DOWNLOAD_BYTES) {
    return { ok: false, reason: `file too large (${Math.round(sizeBytes / 1e6)} MB > ${MAX_DOWNLOAD_BYTES / 1e6} MB)` };
  }
  const buf = await source.download(item.id);
  // The reported size is the source's word; the bytes are the truth.
  if (buf.byteLength > MAX_DOWNLOAD_BYTES) {
    return { ok: false, reason: `file too large (${Math.round(buf.byteLength / 1e6)} MB > ${MAX_DOWNLOAD_BYTES / 1e6} MB)` };
  }
  return extractFromBuffer(buf, ext);
}

/** Format dispatch, separated from Graph I/O so it can be tested with local files. */
export async function extractFromBuffer(buf: ArrayBuffer, ext: string): Promise<ExtractResult> {
  try {
    switch (ext) {
      case ".txt":
      case ".md": {
        const text = new TextDecoder("utf-8", { fatal: false }).decode(buf);
        return finishText(text, "file is empty");
      }
      case ".docx": {
        const tooBig = zipTooBig(new Uint8Array(buf), { maxTotalBytes: MAX_DOCX_UNZIPPED_BYTES, maxEntries: MAX_DOCX_PARTS });
        if (tooBig) {
          const size = tooBig.startsWith("unzips") || tooBig.startsWith("too many");
          return { ok: false, reason: size ? `document refused before parsing: ${tooBig}` : `extraction failed (corrupt or protected file?): ${tooBig}` };
        }
        const { value } = await mammoth.extractRawText({ buffer: Buffer.from(buf) });
        return finishText(value, "document contains no readable text", await checkHidden(() => hiddenDocxText(new Uint8Array(buf))));
      }
      case ".pdf": {
        // pdf.js detaches the buffer it's given - parse a copy so the original
        // bytes stay usable for the scan/OCR payload below.
        const pdf = await getDocumentProxy(new Uint8Array(buf.slice(0)));
        if (pdf.numPages > MAX_PDF_PAGES) {
          return { ok: false, reason: `PDF too long to read (${pdf.numPages} pages > ${MAX_PDF_PAGES})` };
        }
        const { text } = await unpdfExtract(pdf, { mergePages: true });
        if (text.trim()) return finishText(text, "unreachable", await checkHidden(() => hiddenPdfText(new Uint8Array(buf.slice(0)))));
        // No text layer - a scan. Hand it to the OCR path if it's within budget.
        if (pdf.numPages > MAX_SCAN_PAGES) {
          return { ok: false, reason: `scanned PDF too long for OCR (${pdf.numPages} pages > ${MAX_SCAN_PAGES})` };
        }
        if (buf.byteLength > MAX_PDF_BYTES) {
          return { ok: false, reason: `scanned PDF too large for OCR (${Math.round(buf.byteLength / 1e6)} MB)` };
        }
        return { ok: true, mode: "scan", mediaType: "application/pdf", data: new Uint8Array(buf) };
      }
      case ".png":
      case ".jpg":
      case ".jpeg": {
        if (buf.byteLength > MAX_IMAGE_BYTES) {
          return { ok: false, reason: `image too large for OCR (${Math.round(buf.byteLength / 1e6)} MB)` };
        }
        const mediaType: ScanMediaType = ext === ".png" ? "image/png" : "image/jpeg";
        return { ok: true, mode: "scan", mediaType, data: new Uint8Array(buf) };
      }
      default:
        return { ok: false, reason: `unsupported file type "${ext || "none"}"` };
    }
  } catch (err) {
    // Corrupt, truncated, or password-protected files land here → review, never a guess.
    return { ok: false, reason: `extraction failed (corrupt or protected file?): ${err}` };
  }
}

/** The hold reason for hidden text, or null. A file that cannot be checked is held too: fail closed. */
async function checkHidden(find: () => string | Promise<string>): Promise<string | null> {
  try {
    return hiddenReason(await find());
  } catch {
    return "the file could not be checked for hidden text";
  }
}

function finishText(raw: string, emptyReason: string, hidden: string | null = null): ExtractResult {
  const text = raw.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!text) return { ok: false, reason: emptyReason };
  return { ok: true, mode: "text", text: text.slice(0, MAX_CHARS), hidden };
}
