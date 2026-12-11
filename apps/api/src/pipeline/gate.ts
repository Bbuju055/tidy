/**
 * Idempotency gate - the single most important box in the flow.
 * Keyed on the content fingerprint (SharePoint cTag, or sha256 for local folders):
 * our own rename/metadata writes must NOT change it, or the loop never closes.
 * For SharePoint that assumption is what spike/ctag-spike.ts verifies, and the
 * SharePoint source also drops changes whose lastModifiedBy is our own app.
 */
import { findLedgerEntry, insertLedgerEntry } from "../db";
import type { SourceItem } from "../sources/types";

export type GateResult =
  | { verdict: "pass"; ledgerId: number }
  | { verdict: "drop"; reason: string };

export function checkGate(libraryId: string, item: SourceItem): GateResult {
  const existing = findLedgerEntry(libraryId, item.id, item.contentTag);
  if (existing) {
    // Same content fingerprint already handled (or being handled) - this is
    // our own edit coming back around, or a duplicate notification. Loop closed.
    return { verdict: "drop", reason: `already ${existing.status}` };
  }

  const ledgerId = insertLedgerEntry({
    driveId: libraryId,
    itemId: item.id,
    cTag: item.contentTag,
    eTag: item.changeTag,
    status: "seen",
    originalName: item.name,
  });
  return { verdict: "pass", ledgerId };
}
