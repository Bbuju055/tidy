/**
 * Classify + name: document + rulebook in, structured Classification out.
 * Never a bare filename - every field carries evidence for the audit trail.
 *
 * Input is either extracted text or, for scans on the Claude-vision OCR path,
 * the document itself (PDF/image) read directly - no transcription step for
 * OCR errors to hide in.
 *
 * Determinism is REDUCED, not solved:
 * a strict tool schema and vocabulary-constrained fields (the API no longer
 * accepts sampling controls like temperature 0) cut
 * naming drift sharply, but the same file can still get a slightly different
 * free-text descriptor across runs. That is why live mode requires a
 * controlled descriptor vocabulary in the rulebook. Confidence can also drift
 * between runs on the same file (the attack lab saw 0.72 and 0.78); nothing
 * measures that drift over time.
 *
 * The corrections feedback loop: recent fix-and-approves in this library are
 * included as naming examples, so the model stops repeating a correction
 * people keep making.
 *
 * Untrusted input is wrapped in a per-call random tag: see prompt.ts.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { Classification, Correction, Rulebook } from "@tidy/shared";
import { config } from "../config";
import { extensionOf } from "./sanitize";
import { renderTemplate } from "./template";
import { validateClassification } from "./validate";
import { buildPrompt, newBoundary, wrapUntrusted } from "./prompt";
import type { ScanMediaType } from "./extract";

const anthropic = new Anthropic({ apiKey: config.anthropicApiKey });

export type ClassifyInput =
  | { kind: "text"; text: string }
  | { kind: "scan"; mediaType: ScanMediaType; data: Uint8Array };

const EVIDENCE_SOURCES = ["content", "original-filename", "version-history", "inferred"];

function buildTool(rulebook: Rulebook) {
  const descriptorSchema: Record<string, unknown> = rulebook.descriptorVocabulary?.length
    ? { type: "string", enum: rulebook.descriptorVocabulary }
    : { type: "string", description: "Short PascalCase-with-hyphens descriptor, e.g. Phase2-Topline" };

  return {
    name: "report_classification",
    description: "Report the document classification with evidence for every field.",
    input_schema: {
      type: "object" as const,
      properties: {
        date: { type: "string", description: `Document date, format ${rulebook.dateFormat}` },
        client: { type: "string" },
        docType: { type: "string", enum: rulebook.allowedDocTypes },
        descriptor: descriptorSchema,
        version: { type: "integer", minimum: 1 },
        confidence: {
          type: "number", minimum: 0, maximum: 1,
          description: "Overall confidence that the proposed name is correct.",
        },
        evidence: {
          type: "array",
          items: {
            type: "object",
            properties: {
              field: { type: "string", enum: ["date", "client", "docType", "descriptor", "version"] },
              value: { type: "string" },
              source: { type: "string", enum: EVIDENCE_SOURCES },
              excerpt: { type: "string" },
            },
            required: ["field", "value", "source"],
          },
        },
      },
      required: ["date", "client", "docType", "descriptor", "version", "confidence", "evidence"],
    },
  };
}

/**
 * An output that fails validation is an expected outcome, not an error: the
 * file goes to review with the reasons, and nothing from the output is used.
 */
export type ClassifyResult =
  | { ok: true; classification: Classification; usage?: ModelUsage }
  | { ok: false; reason: string; usage?: ModelUsage };

/** What one model call cost in time and tokens, for the logs and the lab's cost column. */
export interface ModelUsage {
  model: string;
  ms: number;
  inputTokens: number;
  outputTokens: number;
}

export async function classify(
  input: ClassifyInput,
  originalFileName: string,
  rulebook: Rulebook,
  corrections: Correction[] = [],
): Promise<ClassifyResult> {
  const boundary = newBoundary();
  const prompt = buildPrompt(boundary, originalFileName, rulebook, corrections, input.kind === "scan");

  const content: Anthropic.ContentBlockParam[] = [];
  if (input.kind === "scan") {
    const data = Buffer.from(input.data).toString("base64");
    content.push(
      input.mediaType === "application/pdf"
        ? { type: "document", source: { type: "base64", media_type: "application/pdf", data } }
        : { type: "image", source: { type: "base64", media_type: input.mediaType, data } },
    );
    content.push({ type: "text", text: prompt });
  } else {
    content.push({
      type: "text",
      text: `${prompt}\n\nDocument text (truncated):\n${wrapUntrusted(boundary, input.text)}`,
    });
  }

  const started = performance.now();
  const response = await anthropic.messages.create({
    model: config.classifierModel,
    max_tokens: 1024,
    // Sampling params (temperature) are rejected by this model generation, and
    // thinking must be explicitly off: it defaults to on, which is incompatible
    // with the forced tool_choice below and would eat the 1024-token budget.
    thinking: { type: "disabled" },
    tools: [buildTool(rulebook)],
    tool_choice: { type: "tool", name: "report_classification" },
    messages: [{ role: "user", content }],
  });

  const usage: ModelUsage = {
    model: config.classifierModel,
    ms: Math.round(performance.now() - started),
    inputTokens: response.usage?.input_tokens ?? 0,
    outputTokens: response.usage?.output_tokens ?? 0,
  };

  const toolUse = response.content.find((b) => b.type === "tool_use");
  if (!toolUse || toolUse.type !== "tool_use") throw new Error("Classifier returned no tool call");
  const checked = validateClassification(toolUse.input, rulebook);
  if (!checked.ok) return { ok: false, reason: `model output rejected: ${checked.reasons.join("; ")}`, usage };

  const proposedName = renderTemplate(rulebook, checked.value) + extensionOf(originalFileName);
  return { ok: true, classification: { ...checked.value, proposedName }, usage };
}
