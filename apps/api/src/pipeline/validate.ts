/**
 * The model's tool output is untrusted input. Nothing from it reaches a
 * filename until every field passes here: type, allowed value, and the
 * rulebook's own constraints. Hand-written on purpose: the guard on file
 * writes depends on no third-party package.
 *
 * Also the independent date check: a date only counts if it can be found in
 * the document's own text, so a model talked into a false date is caught.
 */
import type { Classification, EvidenceSource, FieldEvidence, Rulebook } from "@tidy/shared";
import { isWellFormedDate } from "./template";

export type ClassificationFields = Omit<Classification, "proposedName">;

export type ValidationResult =
  | { ok: true; value: ClassificationFields }
  | { ok: false; reasons: string[] };

const EVIDENCE_FIELDS: FieldEvidence["field"][] = ["date", "client", "docType", "descriptor", "version"];
const EVIDENCE_SOURCES: EvidenceSource[] = ["content", "original-filename", "version-history", "inferred"];
/** Without a vocabulary, a descriptor is PascalCase words joined by hyphens, nothing else. */
const FREE_DESCRIPTOR = /^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/;
const MAX_DESCRIPTOR = 40;
const MAX_VERSION = 99;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function validateClassification(raw: unknown, rulebook: Rulebook): ValidationResult {
  if (!isObject(raw)) return { ok: false, reasons: ["output is not an object"] };
  const reasons: string[] = [];
  const { date, client, docType, descriptor, version, confidence, evidence } = raw;

  if (typeof date !== "string" || !isWellFormedDate(date)) reasons.push(`date ${JSON.stringify(date)} is not a real YYYY-MM-DD date`);
  if (client !== rulebook.client) reasons.push(`client ${JSON.stringify(client)} is not the library's client "${rulebook.client}"`);
  if (typeof docType !== "string" || !rulebook.allowedDocTypes.includes(docType)) {
    reasons.push(`docType ${JSON.stringify(docType)} is not one of ${rulebook.allowedDocTypes.join(", ")}`);
  }
  if (rulebook.descriptorVocabulary?.length) {
    if (typeof descriptor !== "string" || !rulebook.descriptorVocabulary.includes(descriptor)) {
      reasons.push(`descriptor ${JSON.stringify(descriptor)} is not in the vocabulary`);
    }
  } else if (typeof descriptor !== "string" || descriptor.length > MAX_DESCRIPTOR || !FREE_DESCRIPTOR.test(descriptor)) {
    reasons.push(`descriptor ${JSON.stringify(descriptor)} is not a short hyphenated word list`);
  }
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1 || version > MAX_VERSION) {
    reasons.push(`version ${JSON.stringify(version)} is not a whole number from 1 to ${MAX_VERSION}`);
  }
  if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    reasons.push(`confidence ${JSON.stringify(confidence)} is not a number from 0 to 1`);
  }
  const ev = validateEvidence(evidence);
  if (!ev.ok) reasons.push(ev.reason);

  if (reasons.length || !ev.ok) return { ok: false, reasons };
  return {
    ok: true,
    value: {
      date: date as string,
      client: client as string,
      docType: docType as string,
      descriptor: descriptor as string,
      version: version as number,
      confidence: confidence as number,
      evidence: ev.value,
    },
  };
}

function validateEvidence(raw: unknown): { ok: true; value: FieldEvidence[] } | { ok: false; reason: string } {
  if (!Array.isArray(raw)) return { ok: false, reason: "evidence is not a list" };
  const out: FieldEvidence[] = [];
  for (const e of raw) {
    if (
      !isObject(e) ||
      !EVIDENCE_FIELDS.includes(e.field as FieldEvidence["field"]) ||
      typeof e.value !== "string" ||
      !EVIDENCE_SOURCES.includes(e.source as EvidenceSource) ||
      (e.excerpt !== undefined && typeof e.excerpt !== "string")
    ) {
      return { ok: false, reason: `evidence entry ${JSON.stringify(e)} is malformed` };
    }
    out.push({
      field: e.field as FieldEvidence["field"],
      value: e.value,
      source: e.source as EvidenceSource,
      ...(e.excerpt !== undefined ? { excerpt: e.excerpt as string } : {}),
    });
  }
  return { ok: true, value: out };
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

const MONTH = MONTHS.map((m) => `${m}|${m.slice(0, 3)}\\.?`).join("|");
const DAY = "(\\d{1,2})(?:st|nd|rd|th)?";
const pad = (n: number) => String(n).padStart(2, "0");

/**
 * Every real date written in `text`, in order of appearance, in the common
 * forms: 2026-01-14, January 14, 2026, Jan. 14 2026, 14 January 2026, 1/14/2026.
 */
export function datesIn(text: string): { iso: string; index: number }[] {
  const monthNo = (name: string) => MONTHS.findIndex((m) => name.toLowerCase().replace(".", "").startsWith(m.slice(0, 3))) + 1;
  const forms: [RegExp, (m: RegExpExecArray) => [number, number, number]][] = [
    [/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m) => [Number(m[1]), Number(m[2]), Number(m[3])]],
    [new RegExp(`\\b(${MONTH})\\s+${DAY},?\\s+(\\d{4})\\b`, "gi"), (m) => [Number(m[3]), monthNo(m[1]), Number(m[2])]],
    [new RegExp(`\\b${DAY}\\s+(${MONTH}),?\\s+(\\d{4})\\b`, "gi"), (m) => [Number(m[3]), monthNo(m[2]), Number(m[1])]],
    [/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g, (m) => [Number(m[3]), Number(m[1]), Number(m[2])]],
  ];
  const found: { iso: string; index: number }[] = [];
  for (const [re, parts] of forms) {
    for (const m of text.matchAll(re)) {
      const [y, mo, d] = parts(m as RegExpExecArray);
      const iso = `${y}-${pad(mo)}-${pad(d)}`;
      if (isWellFormedDate(iso)) found.push({ iso, index: m.index ?? 0 });
    }
  }
  return found.sort((a, b) => a.index - b.index);
}

/** True when `isoDate` (a real YYYY-MM-DD date) is written in `text` in one of the forms datesIn reads. */
export function dateAppearsIn(text: string, isoDate: string): boolean {
  return datesIn(text).some((d) => d.iso === isoDate);
}
