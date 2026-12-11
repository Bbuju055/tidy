/**
 * REST surface for the admin UI (apps/web).
 */
import { Hono } from "hono";
import type { Rulebook } from "@tidy/shared";
import {
  getLedgerEntry, getRulebook, insertCorrection, listCorrections, listLedger, listLibraries,
  putRulebook, setDryRun, updateLedgerEntry, upsertLibrary, getLibrary, INTERRUPTED,
} from "./db";
import { ensureMetadataColumns, getDriveInfo, getToken } from "./graph";
import { config, hasGraphCredentials, webhooksEnabled } from "./config";
import { sanitizeFileName } from "./pipeline/sanitize";
import { renameWithCollisions, writeBack } from "./pipeline/apply";
import { ChangedSinceReadError, NameTakenError } from "./sources/types";
import { reprocessEntry, triggerPoll } from "./pipeline/poller";
import { ensureSubscriptions } from "./subscriptions";
import { libraryAllowed, sourceFor } from "./sources";
import { isGenuineNotification } from "./webhook";
import { requireAdmin, type AuthEnv } from "./auth";
import { liveModeGap } from "./pipeline/evidence";

export const api = new Hono<AuthEnv>();

/**
 * graph reports "ok" only after a real token round-trip, not just because
 * credentials are present. The token is cached, so polling this is cheap.
 */
api.get("/health", async (c) => {
  let graph: "ok" | "invalid" | "unset" = "unset";
  if (hasGraphCredentials()) {
    try {
      await getToken();
      graph = "ok";
    } catch {
      graph = "invalid";
    }
  }
  return c.json({ ok: true, graph, webhooks: webhooksEnabled(), localFolders: config.localRoots.length });
});

// ---------- Graph change notifications (the doorbell) ----------

api.post("/graph/webhook", async (c) => {
  // Fail closed: without a client state, forged notifications cannot be told apart.
  if (!config.webhookClientState) return c.json({ error: "webhooks are off: WEBHOOK_CLIENT_STATE is not set" }, 503);

  // Subscription handshake: Graph POSTs ?validationToken= and expects it echoed
  // back as plain text within 10 seconds.
  const validationToken = c.req.query("validationToken");
  if (validationToken) return c.text(validationToken, 200);

  const body = await c.req.json().catch(() => null);

  // The doorbell rings but doesn't say who's there: acknowledge fast, then let
  // the delta sweep discover what actually changed. Never block the response.
  if (isGenuineNotification(body, config.webhookClientState)) setTimeout(() => void triggerPoll(), 0);
  return c.body(null, 202);
});

// ---------- everything below needs an admin token ----------
// Registered after /health and the webhook, so those two stay open: health
// carries no data, and Graph cannot sign in to deliver notifications.
api.use("*", requireAdmin);

// ---------- libraries ----------

api.get("/libraries", (c) => c.json(listLibraries()));

/** Onboard a SharePoint library: resolve it, provision metadata columns, start in dry-run. Local folders come from TIDY_LOCAL_ROOTS only. */
api.post("/libraries", async (c) => {
  const body = await c.req.json<{ driveId: string }>();
  if (!body.driveId) return c.json({ error: "driveId required" }, 400);
  const info = await getDriveInfo(body.driveId);
  const created = await ensureMetadataColumns(info.id);
  upsertLibrary({ id: info.id, source: "sharepoint", siteId: info.siteId, displayName: info.name, dryRun: true });
  if (webhooksEnabled()) await ensureSubscriptions();
  return c.json({ library: getLibrary(info.id), columnsCreated: created });
});

api.patch("/libraries/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{ dryRun?: boolean }>();
  // Live mode needs every list Tidy checks names against: see liveModeGap.
  if (body.dryRun === false) {
    const rb = getRulebook(id);
    const gap = rb ? liveModeGap(rb) : "a rulebook";
    if (gap) return c.json({ error: `live mode needs ${gap}` }, 409);
  }
  if (typeof body.dryRun === "boolean") setDryRun(id, body.dryRun);
  return c.json(getLibrary(id));
});

// ---------- rulebooks ----------

api.get("/libraries/:id/rulebook", (c) => {
  const rb = getRulebook(c.req.param("id"));
  return rb ? c.json(rb) : c.json({ error: "no rulebook" }, 404);
});

/** Recent fix-and-approve corrections - recurring ones should graduate into rulebook vocabulary. */
api.get("/libraries/:id/corrections", (c) => c.json(listCorrections(c.req.param("id"), 25)));

api.put("/libraries/:id/rulebook", async (c) => {
  const rb = await c.req.json<Rulebook>();
  if (!rb.template || !rb.client || !Array.isArray(rb.allowedDocTypes) || typeof rb.confidenceThreshold !== "number") {
    return c.json({ error: "rulebook needs template, client, allowedDocTypes, confidenceThreshold" }, 400);
  }
  const gap = liveModeGap(rb);
  if (getLibrary(c.req.param("id"))?.dryRun === false && gap) {
    return c.json({ error: `this library is live, and this rulebook lacks ${gap}: switch it to dry-run first` }, 409);
  }
  putRulebook(c.req.param("id"), rb);
  return c.json(rb);
});

// ---------- activity + review ----------

api.get("/activity", (c) => c.json(listLedger({ limit: 200 })));

/**
 * Waiting for a person: held files, and files whose processing failed (a model
 * outage, say). A failed file won't change on its own, so no change feed would
 * bring it back; here someone can name it or dismiss it.
 */
const REVIEWABLE = ["needs_review", "failed"] as const;
const reviewable = (status: string) => (REVIEWABLE as readonly string[]).includes(status);
/** A model outage or a restart, not a decision by a check. */
const retryable = (e: { status: string; error: string | null }) =>
  e.status === "failed" || (e.status === "needs_review" && e.error === INTERRUPTED);

api.get("/review", (c) => c.json(listLedger({ status: [...REVIEWABLE] })));

/** Approve as proposed, or fix-and-approve with an edited name. */
api.post("/review/:id/approve", async (c) => {
  const id = Number(c.req.param("id"));
  const entry = getLedgerEntry(id);
  if (!entry) return c.json({ error: "not found" }, 404);
  if (!reviewable(entry.status)) return c.json({ error: `entry is ${entry.status}` }, 409);

  const body = await c.req.json<{ name?: string }>().catch(() => ({}) as { name?: string });
  const name = sanitizeFileName(body.name ?? entry.proposedName ?? "");
  if (!name) return c.json({ error: "no proposed name to apply; provide one" }, 400);

  const lib = getLibrary(entry.driveId);
  if (!lib) return c.json({ error: `library ${entry.driveId} is no longer configured` }, 409);
  if (!libraryAllowed(lib)) return c.json({ error: `the folder "${lib.displayName}" is no longer in TIDY_LOCAL_ROOTS` }, 409);
  const source = sourceFor(lib);

  // Re-read the live item so the rename is conditional on its CURRENT change fingerprint.
  const item = await source.getItem(entry.itemId);
  if (item.contentTag !== entry.cTag) {
    updateLedgerEntry(id, { status: "dropped", error: "content changed since review was queued" });
    return c.json({ error: "file content changed since this was queued; re-process" }, 409);
  }
  // Same collision policy as the auto path: a taken name gets a " (2)" suffix,
  // and a file that already has the name (renamed before an interruption) keeps it.
  const finalName = await renameWithCollisions(source, entry.itemId, name, item.changeTag ?? undefined, item.name);
  // Recorded before the metadata write, so a failure there cannot hide the rename.
  updateLedgerEntry(id, { status: "applied", finalName, actor: c.get("actor") });
  // Same write-back as the auto path: classification fields when we have them,
  // OriginalName always (extraction-failed entries have no classification).
  const metadataError = await writeBack(source, entry, entry.classification);
  if (metadataError) updateLedgerEntry(id, { error: metadataError });

  // The feedback loop: a fix-and-approve is a correction. Recorded per library
  // and fed to the classifier as "don't repeat this" examples.
  if (entry.proposedName && name !== sanitizeFileName(entry.proposedName)) {
    insertCorrection({
      driveId: entry.driveId,
      ledgerId: entry.id,
      originalName: entry.originalName ?? "",
      proposedName: entry.proposedName,
      correctedName: name,
    });
  }
  return c.json(getLedgerEntry(id));
});

/**
 * Undo: rename an applied file back to its original name. Refused when the
 * file was edited or renamed since, or when the original name is now taken,
 * so an undo never overwrites anything or reverts someone else's change.
 * Then Tidy's metadata columns are emptied, so the file looks untouched.
 */
api.post("/activity/:id/undo", async (c) => {
  const id = Number(c.req.param("id"));
  const entry = getLedgerEntry(id);
  if (!entry) return c.json({ error: "not found" }, 404);
  if (entry.status !== "applied") return c.json({ error: `entry is ${entry.status}` }, 409);
  if (!entry.originalName || !entry.finalName || entry.originalName === entry.finalName) {
    return c.json({ error: "this file was not renamed, so there is nothing to undo" }, 409);
  }

  const lib = getLibrary(entry.driveId);
  if (!lib) return c.json({ error: `library ${entry.driveId} is no longer configured` }, 409);
  if (!libraryAllowed(lib)) return c.json({ error: `the folder "${lib.displayName}" is no longer in TIDY_LOCAL_ROOTS` }, 409);
  const source = sourceFor(lib);

  const item = await source.getItem(entry.itemId);
  if (item.contentTag !== entry.cTag) return c.json({ error: "the file was edited since it was renamed" }, 409);
  if (item.name !== entry.finalName) return c.json({ error: `the file was renamed again since, to "${item.name}"` }, 409);

  try {
    await source.rename(entry.itemId, entry.originalName, item.changeTag ?? undefined);
  } catch (err) {
    if (err instanceof NameTakenError) return c.json({ error: `another file is now called "${entry.originalName}"` }, 409);
    if (err instanceof ChangedSinceReadError) return c.json({ error: "the file changed while undoing; try again" }, 409);
    throw err;
  }
  try {
    await source.clearMetadata(entry.itemId);
  } catch (err) {
    // The name is already back, so the entry is undone either way; say what is left.
    const error = `original name restored, but clearing Tidy's columns failed: ${err instanceof Error ? err.message : String(err)}`;
    updateLedgerEntry(id, { status: "undone", actor: c.get("actor"), error });
    return c.json({ error }, 502);
  }
  updateLedgerEntry(id, { status: "undone", actor: c.get("actor") });
  return c.json(getLedgerEntry(id));
});

/**
 * Retry: run the pipeline again for a file whose model call failed (an
 * outage) or whose run was cut off by a restart. Only those: a file held by a
 * check is held for a reason, and asking the model again is not a way past it.
 */
api.post("/review/:id/retry", async (c) => {
  const id = Number(c.req.param("id"));
  const entry = getLedgerEntry(id);
  if (!entry) return c.json({ error: "not found" }, 404);
  if (!retryable(entry)) return c.json({ error: "only a failed or interrupted file can be retried" }, 409);
  const res = await reprocessEntry(id);
  if (!res.ok) return c.json({ error: res.error }, res.status as 404 | 409);
  return c.json(getLedgerEntry(id));
});

api.post("/review/:id/dismiss", (c) => {
  const id = Number(c.req.param("id"));
  const entry = getLedgerEntry(id);
  if (!entry) return c.json({ error: "not found" }, 404);
  if (!reviewable(entry.status)) return c.json({ error: `entry is ${entry.status}` }, 409);
  updateLedgerEntry(id, { status: "dropped", error: "dismissed", actor: c.get("actor") });
  return c.json(getLedgerEntry(id));
});
