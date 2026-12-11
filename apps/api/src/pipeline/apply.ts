/**
 * Apply: rename + metadata + original name preserved + ledger "applied".
 * The rename is conditional on the change fingerprint read at gate time
 * (eTag / mtime:size), so a file edited mid-pipeline is never renamed from
 * stale content: the source refuses, we drop this run, and the newer version
 * flows through the pipeline on its own.
 */
import type { Classification, LedgerEntry } from "@tidy/shared";
import { updateLedgerEntry } from "../db";
import { ChangedSinceReadError, NameTakenError, type Source } from "../sources/types";
import { sanitizeFileName, withCollisionSuffix } from "./sanitize";
import { errorMessage } from "../log";

/** Thrown when the file changed between gate and apply. The caller must NOT treat this as a failure. */
export class StaleContentError extends Error {
  constructor() {
    super("content changed mid-pipeline, rename skipped");
    this.name = "StaleContentError";
  }
}

/**
 * Rename with collision policy: if the target name is taken, retry with
 * " (2)", " (3)", ... suffixes. Returns the name that actually stuck.
 * Shared by the auto path and review fix-and-approve.
 *
 * When the file already carries the target name (an earlier attempt renamed
 * it, then Tidy stopped before recording that), nothing is renamed: a rename
 * onto its own name must not turn into "name (2)".
 */
export async function renameWithCollisions(
  source: Source,
  itemId: string,
  target: string,
  ifMatch?: string,
  currentName?: string,
): Promise<string> {
  if (currentName === target) return target;
  let finalName = target;
  for (let attempt = 0; ; attempt++) {
    try {
      await source.rename(itemId, finalName, ifMatch);
      return finalName;
    } catch (err) {
      if (err instanceof NameTakenError && attempt < 5) {
        finalName = withCollisionSuffix(target, attempt + 2);
        continue;
      }
      throw err;
    }
  }
}

export interface Applied {
  finalName: string;
  /** Set when the rename went through but writing the metadata columns did not. */
  metadataError?: string;
}

/**
 * Order matters when a step fails halfway:
 *  1. rename (conditional on the content read at gate time)
 *  2. record "applied" with the final name in the ledger, at once
 *  3. write the metadata columns
 * If step 3 fails, the file keeps its new name and the entry stays "applied"
 * with the error recorded: undo still works, and nothing claims a rename that
 * did not happen. If Tidy stops between 1 and 2, the entry is moved to Review
 * at the next start (recoverInterruptedEntries) and approving it keeps the
 * name already on the file (see renameWithCollisions). See docs/OPERATIONS.md.
 */
export async function applyRename(source: Source, entry: LedgerEntry, classification: Classification): Promise<Applied> {
  const target = sanitizeFileName(classification.proposedName);

  let finalName = target;
  if (target !== entry.originalName) {
    try {
      finalName = await renameWithCollisions(source, entry.itemId, target, entry.eTag ?? undefined, entry.originalName ?? undefined);
    } catch (err) {
      if (err instanceof ChangedSinceReadError) {
        // File changed since we read it. Drop this run; the new content will
        // arrive through the change feed with a fresh content fingerprint.
        updateLedgerEntry(entry.id, { status: "dropped", error: "content changed mid-pipeline" });
        throw new StaleContentError();
      }
      throw err;
    }
  }
  // Already correctly named: metadata still gets written, but no rename churn.
  updateLedgerEntry(entry.id, { status: "applied", finalName });

  const metadataError = await writeBack(source, entry, classification);
  if (metadataError) updateLedgerEntry(entry.id, { error: metadataError });
  return { finalName, ...(metadataError ? { metadataError } : {}) };
}

/** Write the metadata columns; returns what went wrong, or null. Never throws: the rename already happened. */
export async function writeBack(source: Source, entry: Pick<LedgerEntry, "itemId" | "originalName">, c: Classification | null): Promise<string | null> {
  try {
    await source.writeMetadata(entry.itemId, {
      docType: c?.docType,
      client: c?.client,
      docDate: c?.date,
      originalName: entry.originalName ?? undefined,
    });
    return null;
  } catch (err) {
    return `renamed, but writing the metadata columns failed: ${errorMessage(err)}`;
  }
}
