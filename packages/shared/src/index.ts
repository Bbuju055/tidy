/**
 * Shared types for the SharePoint auto-naming pipeline.
 * These are the contract between the pipeline (apps/api) and the admin UI (apps/web).
 */

/** Where a library's files live. */
export type LibrarySource = "sharepoint" | "local";

/**
 * A watched library: a SharePoint document library ("drive" in Graph
 * vocabulary) or a local folder configured with TIDY_LOCAL_ROOTS.
 */
export interface Library {
  /** Graph drive id, or "local-" + a hash of the folder path. Primary key. */
  id: string;
  source: LibrarySource;
  /** SharePoint site id ("" for local folders and drives that don't expose it). */
  siteId: string;
  displayName: string;
  /** When true the pipeline proposes names but never writes to SharePoint. */
  dryRun: boolean;
  createdAt: string;
}

/** Per-library naming convention. Config, not code. */
export interface Rulebook {
  /**
   * Filename template. Placeholders: {date} {client} {doctype} {descriptor} {version}
   * e.g. "{date}_{client}_{doctype}_{descriptor}_v{version}"
   */
  template: string;
  client: string;
  /** Only "YYYY-MM-DD" supported in v1. */
  dateFormat: "YYYY-MM-DD";
  allowedDocTypes: string[];
  /**
   * Controlled vocabulary for the descriptor segment. When omitted the model
   * free-texts it - the consistency trap.
   */
  descriptorVocabulary?: string[];
  /**
   * Phrases that show a document is of each doc type, e.g.
   * PressRelease: ["FOR IMMEDIATE RELEASE"]. Live mode needs at least one for
   * every allowed doc type: Tidy checks the text, not the model's word.
   */
  docTypeMarkers?: Record<string, string[]>;
  /**
   * Keywords that show each descriptor applies, e.g. "Phase2-Topline": ["topline"].
   * Live mode needs at least one for every descriptor in the vocabulary.
   */
  descriptorKeywords?: Record<string, string[]>;
  /** Classifications at or above this go down the auto-apply path. */
  confidenceThreshold: number;
}

export type EvidenceSource =
  | "content"
  | "original-filename"
  | "version-history"
  | "inferred";

/** Where the model found each field - the audit trail. */
export interface FieldEvidence {
  field: "date" | "client" | "docType" | "descriptor" | "version";
  value: string;
  source: EvidenceSource;
  /** Short excerpt from the document supporting the value, when source is "content". */
  excerpt?: string;
}

/** Structured output of the classify stage. Never a bare filename. */
export interface Classification {
  date: string;
  client: string;
  docType: string;
  descriptor: string;
  version: number;
  proposedName: string;
  confidence: number;
  evidence: FieldEvidence[];
}

export type LedgerStatus =
  | "seen"          // gate passed, work started
  | "in_progress"   // mid-pipeline
  | "applied"       // renamed + metadata written
  | "dropped"       // our own edit came back around - loop closed
  | "needs_review"  // below threshold, dry-run proposal, or extraction fallback
  | "failed"        // unrecoverable error, see `error`
  | "undone";       // an admin put the original name back

/** One row in the idempotency ledger, keyed on (driveId, itemId, cTag). */
export interface LedgerEntry {
  id: number;
  driveId: string;
  itemId: string;
  /** Content fingerprint - changes only when file content changes. */
  cTag: string;
  /** Change fingerprint - changes on ANY edit. Used for if-match on writes. */
  eTag: string | null;
  status: LedgerStatus;
  originalName: string | null;
  proposedName: string | null;
  finalName: string | null;
  confidence: number | null;
  evidence: FieldEvidence[] | null;
  /** Full classify-stage output - what review-approve writes to metadata columns. */
  classification: Classification | null;
  error: string | null;
  /** The admin who approved, dismissed or undid this entry; null for automatic steps. */
  actor: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * A fix-and-approve: what the model proposed vs. what the human chose.
 * Fed back into the classifier prompt per library, and shown in the admin UI so
 * recurring corrections can graduate into rulebook vocabulary.
 */
export interface Correction {
  id: number;
  driveId: string;
  ledgerId: number;
  originalName: string;
  proposedName: string;
  correctedName: string;
  createdAt: string;
}

/** Metadata columns the pipeline writes back. Provisioned at library onboarding. */
export const METADATA_COLUMNS = {
  docType: "AutoDocType",
  client: "AutoClient",
  docDate: "AutoDocDate",
  originalName: "AutoOriginalName",
} as const;
