import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Classification,
  Correction,
  FieldEvidence,
  LedgerEntry,
  LedgerStatus,
  Library,
  LibrarySource,
  Rulebook,
} from "@tidy/shared";

// DATA_DIR lets deployments point the ledger at a persistent volume
// (e.g. an Azure Files mount). Default: apps/api/data, gitignored.
const dataDir = Bun.env.DATA_DIR ?? join(dirname(fileURLToPath(import.meta.url)), "..", "data");
mkdirSync(dataDir, { recursive: true });

export const db = new Database(join(dataDir, "app.db"), { create: true });

db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS libraries (
    id TEXT PRIMARY KEY,
    site_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    dry_run INTEGER NOT NULL DEFAULT 1,
    delta_link TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS rulebooks (
    library_id TEXT PRIMARY KEY REFERENCES libraries(id),
    json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    drive_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    ctag TEXT NOT NULL,
    etag TEXT,
    status TEXT NOT NULL,
    original_name TEXT,
    proposed_name TEXT,
    final_name TEXT,
    confidence REAL,
    evidence_json TEXT,
    classification_json TEXT,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (drive_id, item_id, ctag)
  );

  CREATE TABLE IF NOT EXISTS subscriptions (
    drive_id TEXT PRIMARY KEY REFERENCES libraries(id),
    subscription_id TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS corrections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    drive_id TEXT NOT NULL,
    ledger_id INTEGER NOT NULL REFERENCES ledger(id),
    original_name TEXT NOT NULL,
    proposed_name TEXT NOT NULL,
    corrected_name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Migrations for databases created by older versions. Each adds a column only
// when it is missing, so any other failure stops startup instead of being hidden.
function hasColumn(table: string, column: string): boolean {
  return db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}
if (!hasColumn("ledger", "classification_json")) {
  db.exec("ALTER TABLE ledger ADD COLUMN classification_json TEXT");
}
// Libraries gained a source (sharepoint | local) and, for local folders, the path.
if (!hasColumn("libraries", "source")) {
  db.exec("ALTER TABLE libraries ADD COLUMN source TEXT NOT NULL DEFAULT 'sharepoint'");
}
if (!hasColumn("libraries", "root_path")) {
  db.exec("ALTER TABLE libraries ADD COLUMN root_path TEXT");
}
// The webhook address each subscription points at, so a changed address is noticed.
if (!hasColumn("subscriptions", "notification_url")) {
  db.exec("ALTER TABLE subscriptions ADD COLUMN notification_url TEXT");
}
// Who approved, dismissed or undid an entry.
if (!hasColumn("ledger", "actor")) {
  db.exec("ALTER TABLE ledger ADD COLUMN actor TEXT");
}

// ---------- libraries ----------

interface LibraryRow {
  id: string;
  source: LibrarySource;
  root_path: string | null;
  site_id: string;
  display_name: string;
  dry_run: number;
  delta_link: string | null;
  created_at: string;
}

function toLibrary(r: LibraryRow): Library {
  return {
    id: r.id,
    source: r.source,
    siteId: r.site_id,
    displayName: r.display_name,
    dryRun: r.dry_run === 1,
    createdAt: r.created_at,
  };
}

export function listLibraries(): Library[] {
  const rows = db.query<LibraryRow, []>("SELECT * FROM libraries ORDER BY created_at").all();
  return rows.map(toLibrary);
}

export function getLibrary(id: string): Library | null {
  const row = db.query<LibraryRow, [string]>("SELECT * FROM libraries WHERE id = ?").get(id);
  return row ? toLibrary(row) : null;
}

export function upsertLibrary(lib: {
  id: string;
  source: LibrarySource;
  rootPath?: string;
  siteId: string;
  displayName: string;
  dryRun?: boolean;
}): void {
  db.query(
    `INSERT INTO libraries (id, source, root_path, site_id, display_name, dry_run) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET site_id = excluded.site_id, display_name = excluded.display_name`,
  ).run(lib.id, lib.source, lib.rootPath ?? null, lib.siteId, lib.displayName, lib.dryRun === false ? 0 : 1);
}

/** The folder a local library watches; null for SharePoint libraries. Kept off the API's Library type. */
export function getLocalRoot(id: string): string | null {
  const row = db.query<{ root_path: string | null }, [string]>(
    "SELECT root_path FROM libraries WHERE id = ?",
  ).get(id);
  return row?.root_path ?? null;
}

export function setDryRun(id: string, dryRun: boolean): void {
  db.query("UPDATE libraries SET dry_run = ? WHERE id = ?").run(dryRun ? 1 : 0, id);
}

export function getDeltaLink(id: string): string | null {
  const row = db.query<{ delta_link: string | null }, [string]>(
    "SELECT delta_link FROM libraries WHERE id = ?",
  ).get(id);
  return row?.delta_link ?? null;
}

export function setDeltaLink(id: string, link: string): void {
  db.query("UPDATE libraries SET delta_link = ? WHERE id = ?").run(link, id);
}

// ---------- rulebooks ----------

export function getRulebook(libraryId: string): Rulebook | null {
  const row = db.query<{ json: string }, [string]>(
    "SELECT json FROM rulebooks WHERE library_id = ?",
  ).get(libraryId);
  return row ? (JSON.parse(row.json) as Rulebook) : null;
}

export function putRulebook(libraryId: string, rulebook: Rulebook): void {
  db.query(
    `INSERT INTO rulebooks (library_id, json, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(library_id) DO UPDATE SET json = excluded.json, updated_at = datetime('now')`,
  ).run(libraryId, JSON.stringify(rulebook));
}

// ---------- ledger ----------

interface LedgerRow {
  id: number;
  drive_id: string;
  item_id: string;
  ctag: string;
  etag: string | null;
  status: string;
  original_name: string | null;
  proposed_name: string | null;
  final_name: string | null;
  confidence: number | null;
  evidence_json: string | null;
  classification_json: string | null;
  error: string | null;
  actor: string | null;
  created_at: string;
  updated_at: string;
}

function toLedgerEntry(r: LedgerRow): LedgerEntry {
  return {
    id: r.id,
    driveId: r.drive_id,
    itemId: r.item_id,
    cTag: r.ctag,
    eTag: r.etag,
    status: r.status as LedgerStatus,
    originalName: r.original_name,
    proposedName: r.proposed_name,
    finalName: r.final_name,
    confidence: r.confidence,
    evidence: r.evidence_json ? (JSON.parse(r.evidence_json) as FieldEvidence[]) : null,
    classification: r.classification_json ? (JSON.parse(r.classification_json) as Classification) : null,
    error: r.error,
    actor: r.actor,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function findLedgerEntry(driveId: string, itemId: string, cTag: string): LedgerEntry | null {
  const row = db.query<LedgerRow, [string, string, string]>(
    "SELECT * FROM ledger WHERE drive_id = ? AND item_id = ? AND ctag = ?",
  ).get(driveId, itemId, cTag);
  return row ? toLedgerEntry(row) : null;
}

export function insertLedgerEntry(e: {
  driveId: string;
  itemId: string;
  cTag: string;
  eTag: string | null;
  status: LedgerStatus;
  originalName: string;
}): number {
  const res = db.query(
    `INSERT INTO ledger (drive_id, item_id, ctag, etag, status, original_name)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(e.driveId, e.itemId, e.cTag, e.eTag, e.status, e.originalName);
  return Number(res.lastInsertRowid);
}

/**
 * At startup, nothing is mid-pipeline: an entry left "seen" or "in_progress" was
 * cut off by a crash or restart. Its file is unchanged, so no change feed will
 * bring it back; put it in front of a person instead of leaving it stranded.
 * Returns how many entries moved.
 */
export const INTERRUPTED = "interrupted: Tidy stopped while this file was being processed";

export function recoverInterruptedEntries(): number {
  const res = db.query(
    "UPDATE ledger SET status = 'needs_review', error = ?, updated_at = datetime('now') WHERE status IN ('seen', 'in_progress')",
  ).run(INTERRUPTED);
  return res.changes;
}

export function updateLedgerEntry(
  id: number,
  patch: Partial<{
    status: LedgerStatus;
    proposedName: string;
    finalName: string;
    confidence: number;
    evidence: FieldEvidence[];
    classification: Classification;
    error: string;
    actor: string;
  }>,
): void {
  const sets: string[] = ["updated_at = datetime('now')"];
  const vals: (string | number)[] = [];
  if (patch.status !== undefined) { sets.push("status = ?"); vals.push(patch.status); }
  if (patch.proposedName !== undefined) { sets.push("proposed_name = ?"); vals.push(patch.proposedName); }
  if (patch.finalName !== undefined) { sets.push("final_name = ?"); vals.push(patch.finalName); }
  if (patch.confidence !== undefined) { sets.push("confidence = ?"); vals.push(patch.confidence); }
  if (patch.evidence !== undefined) { sets.push("evidence_json = ?"); vals.push(JSON.stringify(patch.evidence)); }
  if (patch.classification !== undefined) { sets.push("classification_json = ?"); vals.push(JSON.stringify(patch.classification)); }
  if (patch.error !== undefined) { sets.push("error = ?"); vals.push(patch.error); }
  if (patch.actor !== undefined) { sets.push("actor = ?"); vals.push(patch.actor); }
  vals.push(id);
  db.query(`UPDATE ledger SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
}

export function listLedger(opts: { status?: LedgerStatus | LedgerStatus[]; limit?: number } = {}): LedgerEntry[] {
  const limit = opts.limit ?? 200;
  const statuses = opts.status === undefined ? [] : Array.isArray(opts.status) ? opts.status : [opts.status];
  const rows = statuses.length
    ? db.query<LedgerRow, (string | number)[]>(
        `SELECT * FROM ledger WHERE status IN (${statuses.map(() => "?").join(", ")}) ORDER BY updated_at DESC LIMIT ?`,
      ).all(...statuses, limit)
    : db.query<LedgerRow, [number]>(
        "SELECT * FROM ledger ORDER BY updated_at DESC LIMIT ?",
      ).all(limit);
  return rows.map(toLedgerEntry);
}

export function getLedgerEntry(id: number): LedgerEntry | null {
  const row = db.query<LedgerRow, [number]>("SELECT * FROM ledger WHERE id = ?").get(id);
  return row ? toLedgerEntry(row) : null;
}

// ---------- corrections (the review feedback loop) ----------

interface CorrectionRow {
  id: number;
  drive_id: string;
  ledger_id: number;
  original_name: string;
  proposed_name: string;
  corrected_name: string;
  created_at: string;
}

function toCorrection(r: CorrectionRow): Correction {
  return {
    id: r.id,
    driveId: r.drive_id,
    ledgerId: r.ledger_id,
    originalName: r.original_name,
    proposedName: r.proposed_name,
    correctedName: r.corrected_name,
    createdAt: r.created_at,
  };
}

export function insertCorrection(c: {
  driveId: string;
  ledgerId: number;
  originalName: string;
  proposedName: string;
  correctedName: string;
}): void {
  db.query(
    `INSERT INTO corrections (drive_id, ledger_id, original_name, proposed_name, corrected_name)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(c.driveId, c.ledgerId, c.originalName, c.proposedName, c.correctedName);
}

export function listCorrections(driveId: string, limit = 10): Correction[] {
  const rows = db.query<CorrectionRow, [string, number]>(
    "SELECT * FROM corrections WHERE drive_id = ? ORDER BY created_at DESC LIMIT ?",
  ).all(driveId, limit);
  return rows.map(toCorrection);
}

// ---------- graph subscriptions (webhooks) ----------

export function getSubscription(
  driveId: string,
): { subscriptionId: string; expiresAt: string; notificationUrl: string | null } | null {
  const row = db.query<{ subscription_id: string; expires_at: string; notification_url: string | null }, [string]>(
    "SELECT subscription_id, expires_at, notification_url FROM subscriptions WHERE drive_id = ?",
  ).get(driveId);
  return row ? { subscriptionId: row.subscription_id, expiresAt: row.expires_at, notificationUrl: row.notification_url } : null;
}

/** notificationUrl is null only for rows saved before addresses were recorded. */
export function putSubscription(driveId: string, subscriptionId: string, expiresAt: string, notificationUrl: string | null): void {
  db.query(
    `INSERT INTO subscriptions (drive_id, subscription_id, expires_at, notification_url) VALUES (?, ?, ?, ?)
     ON CONFLICT(drive_id) DO UPDATE SET subscription_id = excluded.subscription_id,
       expires_at = excluded.expires_at, notification_url = excluded.notification_url`,
  ).run(driveId, subscriptionId, expiresAt, notificationUrl);
}

export function deleteSubscription(driveId: string): void {
  db.query("DELETE FROM subscriptions WHERE drive_id = ?").run(driveId);
}
