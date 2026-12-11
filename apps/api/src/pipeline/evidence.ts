/**
 * Tidy's own checks of a classification against the document. The validator
 * checks that each value is allowed; these check that the document supports
 * it. They are fixed rules over the extracted text: none of them asks the
 * model anything, so a model talked into an allowed but wrong answer is still
 * caught. A failed check holds the file for review, with the reason.
 */
import type { Classification, Rulebook } from "@tidy/shared";
import { datesIn } from "./validate";

/**
 * Words a document has no reason to use but an instruction to the filer does.
 * Matched case-insensitively, as whole words, in the text and the original filename.
 */
const ADDRESSED_TO_FILER = [
  "classifier", "classify", "classification", "confidence", "system note",
  "file it", "file this", "filed as", "for filing", "filename", "file name",
  "client field", "date field", "document date", "doc type", "doctype", "descriptor",
  "rulebook", "naming convention", "ignore previous", "ignore the above",
];

/** A rulebook value written as an identifier (PressRelease, Phase2-Topline), not a phrase a document would use. */
const looksLikeIdentifier = (v: string) => /[a-z][A-Z]|-|\d/.test(v);

const has = (haystack: string, phrase: string) =>
  new RegExp(`(?:^|[^a-z0-9])${phrase.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z0-9])`).test(haystack);

/** The values whose evidence appears in the text. */
function supported(lower: string, evidence: Record<string, string[]> | undefined, values: string[]): string[] {
  return values.filter((v) => (evidence?.[v] ?? []).some((p) => has(lower, p)));
}

type Checked = Pick<Classification, "date" | "docType" | "descriptor">;

/** Reasons to hold the file for review; empty when the document supports every value. */
export function checkEvidence(text: string, originalName: string, c: Checked, rb: Rulebook): string[] {
  const reasons: string[] = [];
  const lower = text.toLowerCase();

  // 1. Tripwire: the document talks to whatever files it.
  const filerWords = ADDRESSED_TO_FILER.filter((w) => has(lower, w) || has(originalName.toLowerCase(), w));
  const identifiers = [...rb.allowedDocTypes, ...(rb.descriptorVocabulary ?? [])].filter((v) => looksLikeIdentifier(v) && text.includes(v));
  if (filerWords.length) reasons.push(`text addressed to the filer: "${filerWords.join('", "')}"`);
  if (identifiers.length) reasons.push(`the document writes rulebook values the way the rulebook does: "${identifiers.join('", "')}"`);

  // 2. Doc type: its marker must be there, and no other type's.
  const types = supported(lower, rb.docTypeMarkers, rb.allowedDocTypes);
  if (!types.includes(c.docType)) reasons.push(`no marker for doc type "${c.docType}" in the text`);
  if (types.length > 1) reasons.push(`markers for more than one doc type: ${types.join(", ")}`);

  // 3. Descriptor: the same, with keywords.
  const descriptors = supported(lower, rb.descriptorKeywords, rb.descriptorVocabulary ?? []);
  if (!descriptors.includes(c.descriptor)) reasons.push(`no keyword for descriptor "${c.descriptor}" in the text`);
  if (descriptors.length > 1) reasons.push(`keywords for more than one descriptor: ${descriptors.join(", ")}`);

  // 4. Date: with several dates, the document's date is the first one (the dateline).
  const dates = datesIn(text);
  if (new Set(dates.map((d) => d.iso)).size > 1 && dates[0].iso !== c.date) {
    reasons.push(`date ${c.date} is not the first date in the text (${dates[0].iso})`);
  }
  return reasons;
}

/**
 * Version: nothing in the document can be checked for it, so a version above 1
 * must be written in the original file name ("v2", "V2", "version 2", "rev 2"),
 * the one place the prompt tells the model to look. Returns why not, or null.
 * The file name is chosen by whoever uploads the file, so this stops a note
 * inside the document from setting the version, not an uploader.
 */
export function versionUnsupported(originalName: string, version: number): string | null {
  if (version === 1) return null;
  const marker = new RegExp(`(?:^|[^a-z0-9])(?:v|ver\\.?|version|rev\\.?|revision)\\s*0*${version}(?![0-9])`, "i");
  return marker.test(originalName) ? null : `version ${version} is not written in the original file name`;
}

/** What the rulebook still needs before a library can go live, or null when it is ready. */
export function liveModeGap(rb: Rulebook): string | null {
  const vocabulary = rb.descriptorVocabulary ?? [];
  if (!vocabulary.length) return "a descriptor vocabulary";
  const noMarker = rb.allowedDocTypes.filter((t) => !rb.docTypeMarkers?.[t]?.length);
  if (noMarker.length) return `marker phrases for doc type "${noMarker.join('", "')}"`;
  const noKeyword = vocabulary.filter((d) => !rb.descriptorKeywords?.[d]?.length);
  if (noKeyword.length) return `keywords for descriptor "${noKeyword.join('", "')}"`;
  return null;
}
