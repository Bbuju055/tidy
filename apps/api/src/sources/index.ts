import type { Library } from "@tidy/shared";
import { getLocalRoot } from "../db";
import { localSource } from "./local";
import { sharePointSource } from "./sharepoint";
import type { Source } from "./types";

/**
 * The local folders this process may touch: only the ones registered at startup
 * from the current configuration. A folder that was configured once and later
 * removed keeps its history in the ledger, but the stored path is never again
 * read, renamed or undone.
 */
const allowedLocalRoots = new Set<string>();

export function allowLocalRoot(absPath: string): void {
  allowedLocalRoots.add(absPath);
}

/** For tests: forget every folder, as a restart with new settings would. */
export function forgetLocalRoots(): void {
  allowedLocalRoots.clear();
}

/** Thrown when a library's folder is no longer in the configuration. */
export class FolderNotConfiguredError extends Error {
  constructor(public readonly libraryName: string) {
    super(`the folder "${libraryName}" is no longer in TIDY_LOCAL_ROOTS, so Tidy may not touch it`);
    this.name = "FolderNotConfiguredError";
  }
}

/** Whether Tidy may read and write this library now. */
export function libraryAllowed(library: Library): boolean {
  if (library.source !== "local") return true;
  const root = getLocalRoot(library.id);
  return root !== null && allowedLocalRoots.has(root);
}

/** For tests: wrap every source handed out, to inject failures (a refused rename, a metadata outage). */
let wrap: ((s: Source, library: Library) => Source) | null = null;
export function wrapSourcesForTests(fn: ((s: Source, library: Library) => Source) | null): void {
  wrap = fn;
}

export function sourceFor(library: Library): Source {
  const source = rawSourceFor(library);
  return wrap ? wrap(source, library) : source;
}

function rawSourceFor(library: Library): Source {
  if (library.source === "sharepoint") return sharePointSource(library.id);
  const root = getLocalRoot(library.id);
  if (!root) throw new Error(`local library ${library.id} has no folder recorded`);
  if (!allowedLocalRoots.has(root)) throw new FolderNotConfiguredError(library.displayName);
  return localSource(root);
}
