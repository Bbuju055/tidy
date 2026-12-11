/**
 * Filename template rendering and the date-format check, kept pure so the
 * rules that decide a filename are unit-tested.
 */
import type { Classification, Rulebook } from "@tidy/shared";

export function renderTemplate(
  rulebook: Rulebook,
  c: Pick<Classification, "date" | "client" | "docType" | "descriptor" | "version">,
): string {
  return rulebook.template
    .replaceAll("{date}", c.date)
    .replaceAll("{client}", c.client)
    .replaceAll("{doctype}", c.docType)
    .replaceAll("{descriptor}", c.descriptor)
    .replaceAll("{version}", String(c.version));
}

/**
 * The model is ASKED for the rulebook's date format; nothing guarantees it
 * obeyed. A date that fails this never reaches a filename unreviewed.
 * The format alone is not enough: 2026-13-45 has the right shape, so the date
 * must also exist on the calendar.
 */
export function isWellFormedDate(date: string): boolean {
  // "YYYY-MM-DD" is the only format v1 supports (see Rulebook.dateFormat).
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}
