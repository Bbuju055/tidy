/**
 * A source is where a library's files live: a SharePoint document library or a
 * local folder. The pipeline, review routes and ledger only talk to this
 * interface, so both kinds share one gate, one classifier and one review queue.
 */

/** A file as the pipeline sees it, whatever the source. */
export interface SourceItem {
  /** Stable across renames: Graph item id, or the file's inode for local folders. */
  id: string;
  name: string;
  /** Content fingerprint - changes only when the bytes change (Graph cTag, or sha256). */
  contentTag: string;
  /** Change fingerprint used to make renames conditional (Graph eTag, or mtime:size). */
  changeTag: string | null;
  size?: number;
}

export interface MetadataFields {
  docType?: string;
  client?: string;
  docDate?: string;
  originalName?: string;
}

/** One library's files. Get one with sourceFor(library). */
export interface Source {
  /**
   * Files that changed since `cursor` (null = full listing), plus the cursor to
   * store for next time. Only files: folders, deletions and our own edits are
   * filtered out by the source.
   */
  listChanges(cursor: string | null): Promise<{ items: SourceItem[]; cursor: string }>;
  getItem(itemId: string): Promise<SourceItem>;
  download(itemId: string): Promise<ArrayBuffer>;
  /**
   * Rename in place. Throws NameTakenError when the name exists, and
   * ChangedSinceReadError when `ifMatch` no longer matches the file.
   */
  rename(itemId: string, newName: string, ifMatch?: string): Promise<void>;
  writeMetadata(itemId: string, fields: MetadataFields): Promise<void>;
  /** Empty the metadata Tidy wrote, as undo does. */
  clearMetadata(itemId: string): Promise<void>;
}

/** The target name is already taken in that folder. */
export class NameTakenError extends Error {
  constructor(name: string) {
    super(`name already taken: ${name}`);
    this.name = "NameTakenError";
  }
}

/** The file changed after we read it, so a conditional write was refused. */
export class ChangedSinceReadError extends Error {
  constructor() {
    super("file changed since it was read");
    this.name = "ChangedSinceReadError";
  }
}
