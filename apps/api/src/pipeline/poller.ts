/**
 * The watch loop: each library's change feed on a timer. For SharePoint,
 * webhooks (when configured) ring the doorbell sooner and this stays as backup.
 */
import type { Library } from "@tidy/shared";
import { config, hasAnthropicKey, hasGraphCredentials } from "../config";
import {
  getDeltaLink, getLibrary, getRulebook, listCorrections, listLibraries, setDeltaLink,
  updateLedgerEntry, getLedgerEntry,
} from "../db";
import { libraryAllowed, sourceFor } from "../sources";
import type { Source, SourceItem } from "../sources/types";
import { checkGate } from "./gate";
import { extractText } from "./extract";
import { classify, type ClassifyInput } from "./classify";
import { ocrToText } from "./ocr";
import { applyRename, StaleContentError } from "./apply";
import { dateAppearsIn } from "./validate";
import { checkEvidence, liveModeGap, versionUnsupported } from "./evidence";
import { autoApplyAllowed, recordAutoApply } from "./ratelimit";
import { errorField, errorMessage, log } from "../log";

let polling = false;
let pollQueued = false;

/**
 * Run one delta sweep, coalescing concurrent triggers. Both the timer and
 * webhook notifications funnel through here - a notification that arrives
 * mid-sweep queues exactly one follow-up sweep rather than racing it.
 */
export async function triggerPoll(): Promise<void> {
  if (polling) { pollQueued = true; return; }
  polling = true;
  try {
    do {
      pollQueued = false;
      await pollOnce();
    } while (pollQueued);
  } finally {
    polling = false;
  }
}

export async function pollOnce(): Promise<void> {
  for (const lib of listLibraries()) {
    // Without Graph credentials SharePoint libraries can't be read; startup already warned.
    if (lib.source === "sharepoint" && !hasGraphCredentials()) continue;
    // A local folder no longer in the settings keeps its history but is never read again.
    if (!libraryAllowed(lib)) continue;
    try {
      const source = sourceFor(lib);
      const { items, cursor } = await source.listChanges(getDeltaLink(lib.id));
      for (const item of items) {
        await handleChange(lib, source, item);
      }
      setDeltaLink(lib.id, cursor);
    } catch (err) {
      // One library failing (credentials revoked, folder gone, Graph down) never stops the others.
      log("error", "library.sweep_failed", { library: lib.id, error: errorField(err) });
    }
  }
}

async function handleChange(lib: Library, source: Source, item: SourceItem): Promise<void> {
  // Folders, deletions and (SharePoint) our own edits are already filtered by the source.
  const gate = checkGate(lib.id, item);
  if (gate.verdict === "drop") {
    log("info", "gate.dropped", { library: lib.id, item: item.id, reason: gate.reason });
    return;
  }
  log("info", "gate.passed", { library: lib.id, entry: gate.ledgerId });

  await runPipeline(lib.id, source, item, gate.ledgerId);
}

/**
 * Run the pipeline again for an entry a person sent back (retry after a model
 * outage, or after Tidy was interrupted). Same file, same content: if the
 * content changed meanwhile, the change feed brings the new version as a new
 * entry, and this one is dropped. Returns the entry's status afterwards.
 */
export async function reprocessEntry(ledgerId: number): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const entry = getLedgerEntry(ledgerId);
  if (!entry) return { ok: false, status: 404, error: "not found" };
  const lib = getLibrary(entry.driveId);
  if (!lib) return { ok: false, status: 409, error: `library ${entry.driveId} is no longer configured` };
  if (!libraryAllowed(lib)) return { ok: false, status: 409, error: `the folder "${lib.displayName}" is no longer in TIDY_LOCAL_ROOTS` };
  const source = sourceFor(lib);
  const item = await source.getItem(entry.itemId);
  if (item.contentTag !== entry.cTag) {
    updateLedgerEntry(ledgerId, { status: "dropped", error: "content changed since this was queued; the new version is processed on its own" });
    return { ok: false, status: 409, error: "file content changed since this was queued" };
  }
  log("info", "entry.retry", { library: lib.id, entry: ledgerId });
  await runPipeline(lib.id, source, item, ledgerId);
  return { ok: true };
}

/** Every way a run ends, logged once with its outcome and how long it took. */
function finish(libraryId: string, ledgerId: number, started: number, outcome: string, fields: Record<string, string | number | null> = {}): void {
  log(outcome === "failed" ? "warn" : "info", "pipeline.finished", {
    library: libraryId, entry: ledgerId, outcome, ms: Math.round(performance.now() - started), ...fields,
  });
}

async function runPipeline(libraryId: string, source: Source, item: SourceItem, ledgerId: number): Promise<void> {
  const started = performance.now();
  const hold = (reason: string, error: string) => {
    updateLedgerEntry(ledgerId, { status: "needs_review", error });
    finish(libraryId, ledgerId, started, "needs_review", { reason });
  };
  // Re-read: the mode (dry-run/live) may have been flipped since the sweep started.
  const lib = getLibrary(libraryId);
  const rulebook = lib ? getRulebook(libraryId) : null;
  if (!lib || !rulebook) {
    hold("no_rulebook", "no rulebook configured for this library");
    return;
  }

  updateLedgerEntry(ledgerId, { status: "in_progress" });

  // --- extract ---
  const extracted = await extractText(source, item);
  if (!extracted.ok) {
    hold("unreadable", extracted.reason);
    return;
  }

  // --- classify (scans go via the configured OCR path) ---
  if (!hasAnthropicKey()) {
    hold("no_api_key", "ANTHROPIC_API_KEY not set");
    return;
  }
  let result;
  try {
    let input: ClassifyInput;
    if (extracted.mode === "text") {
      input = { kind: "text", text: extracted.text };
    } else if (config.ocrProvider === "mistral") {
      // Dedicated OCR transcription first, then the ordinary text classifier.
      const text = await ocrToText(extracted.mediaType, extracted.data);
      input = { kind: "text", text };
    } else {
      // Default: the scan goes straight to the classifier as vision input.
      input = { kind: "scan", mediaType: extracted.mediaType, data: extracted.data };
    }
    const corrections = listCorrections(libraryId);
    result = await classify(input, item.name, rulebook, corrections);
  } catch (err) {
    // A model outage, a timeout, a refused key: the file waits in Review, where
    // a person can retry it once the provider is back, or name it by hand.
    updateLedgerEntry(ledgerId, { status: "failed", error: `classify: ${errorMessage(err)}` });
    finish(libraryId, ledgerId, started, "failed", { reason: "model_call_failed", error: errorField(err) });
    return;
  }
  if (result.usage) {
    log("info", "model.called", {
      library: libraryId, entry: ledgerId, model: result.usage.model, ms: result.usage.ms,
      inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens,
    });
  }
  // An output that fails validation never reaches a filename: a human names the file.
  if (!result.ok) {
    hold("output_rejected", result.reason);
    return;
  }
  const classification = result.classification;
  updateLedgerEntry(ledgerId, {
    proposedName: classification.proposedName,
    confidence: classification.confidence,
    evidence: classification.evidence,
    classification,
  });

  // --- confidence gate ---
  if (classification.confidence < rulebook.confidenceThreshold) {
    hold("low_confidence", `confidence ${classification.confidence.toFixed(2)} is below the ${rulebook.confidenceThreshold} threshold`);
    return;
  }

  // --- independent checks: confidence is self-reported, so it is never enough on its own ---
  if (extracted.mode === "scan") {
    // No text layer to check the date against, so a human confirms every scan.
    hold("scan", "scanned document: the date cannot be checked against its text");
    return;
  }
  if (extracted.hidden) {
    // Hidden text can supply the very evidence the checks below look for.
    hold("hidden_text", extracted.hidden);
    return;
  }
  const versionGap = versionUnsupported(item.name, classification.version);
  if (versionGap) {
    hold("version_not_in_filename", versionGap);
    return;
  }
  if (!dateAppearsIn(extracted.text, classification.date)) {
    hold("date_not_in_text", `date ${classification.date} does not appear in the document text`);
    return;
  }
  const unsupported = checkEvidence(extracted.text, item.name, classification, rulebook);
  if (unsupported.length) {
    hold("unsupported_name", `the document does not support this name: ${unsupported.join("; ")}`);
    return;
  }

  // --- dry-run: propose, never write ---
  if (lib.dryRun) {
    hold("dry_run", "dry-run: proposal only");
    return;
  }

  // --- live-mode guards ---
  const gap = liveModeGap(rulebook);
  if (gap) {
    // Live mode needs every list the checks above rely on.
    hold("rulebook_incomplete", `live mode needs ${gap} in the rulebook`);
    return;
  }
  if (!autoApplyAllowed(libraryId, config.autoApplyLimitPerHour)) {
    hold("rate_limited", `auto-apply limit reached (${config.autoApplyLimitPerHour} per hour for this library)`);
    return;
  }

  // --- last look before writing: the model call takes seconds, and an admin may
  // have switched to dry-run or edited the rulebook meanwhile. Decide on now.
  const now = getLibrary(libraryId);
  if (!now || now.dryRun) {
    hold("dry_run_mid_run", "dry-run: switched on while this file was being classified");
    return;
  }
  if (JSON.stringify(getRulebook(libraryId)) !== JSON.stringify(rulebook)) {
    hold("rulebook_changed_mid_run", "the rulebook changed while this file was being classified");
    return;
  }

  // --- apply ---
  try {
    const entry = getLedgerEntry(ledgerId);
    if (!entry) throw new Error(`ledger entry ${ledgerId} vanished`);
    const applied = await applyRename(source, entry, classification);
    recordAutoApply(libraryId);
    finish(libraryId, ledgerId, started, "applied", applied.metadataError ? { reason: "metadata_write_failed" } : {});
  } catch (err) {
    if (err instanceof StaleContentError) {
      // Not a failure: the newer content re-enters via delta on its own.
      finish(libraryId, ledgerId, started, "dropped", { reason: "content_changed_mid_run" });
      return;
    }
    // The rename itself failed (locked file, permission revoked, exhausted
    // collision retries, Graph outage): nothing was renamed, and a human must
    // see it. Never leave the entry stuck "in_progress".
    updateLedgerEntry(ledgerId, { status: "needs_review", error: `apply failed: ${errorMessage(err)}` });
    finish(libraryId, ledgerId, started, "needs_review", { reason: "rename_failed", error: errorField(err) });
  }
}

export function startPoller(): void {
  const mode = config.publicBaseUrl ? "webhooks first, polling as backup" : "polling";
  log("info", "poller.started", { intervalSeconds: config.pollIntervalSeconds, mode });
  void triggerPoll();
  setInterval(() => void triggerPoll(), config.pollIntervalSeconds * 1000);
}
