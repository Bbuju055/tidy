/**
 * Dedicated OCR provider (OCR_PROVIDER=mistral).
 *
 * Transcribes a scanned document to markdown, which then flows through the
 * ordinary text classifier. The default path (OCR_PROVIDER=claude) doesn't use
 * this module at all - scans go straight to the classifier as vision input.
 * This seam is also where Azure Document Intelligence would plug in later.
 *
 * NOTE: written against the Mistral OCR API as of early 2026
 * (POST /v1/ocr, model mistral-ocr-latest, data-URL documents). Verify on
 * first live run - the endpoint is young and may drift.
 */
import { config } from "../config";
import type { ScanMediaType } from "./extract";

interface MistralOcrPage {
  index: number;
  markdown: string;
}

interface MistralOcrResponse {
  pages: MistralOcrPage[];
}

export async function ocrToText(mediaType: ScanMediaType, data: Uint8Array): Promise<string> {
  if (!config.mistralApiKey) throw new Error("OCR_PROVIDER=mistral but MISTRAL_API_KEY is not set");

  const dataUrl = `data:${mediaType};base64,${Buffer.from(data).toString("base64")}`;
  const document =
    mediaType === "application/pdf"
      ? { type: "document_url", document_url: dataUrl }
      : { type: "image_url", image_url: dataUrl };

  const res = await fetch("https://api.mistral.ai/v1/ocr", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.mistralApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: "mistral-ocr-latest", document }),
  });
  if (!res.ok) throw new Error(`Mistral OCR failed (${res.status}): ${await res.text()}`);

  const body = (await res.json()) as MistralOcrResponse;
  const text = (body.pages ?? [])
    .map((p) => p.markdown)
    .join("\n\n")
    .trim();
  if (!text) throw new Error("Mistral OCR returned no text");
  return text;
}
