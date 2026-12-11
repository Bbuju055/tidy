import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { Library } from "@tidy/shared";
import { getLibrary, upsertLibrary } from "../db";
import { allowLocalRoot } from "./index";
import { assertLocalFolderAllowed } from "./local";

/**
 * Register each configured local folder as a library (new ones start in
 * dry-run; existing ones keep their mode). A missing folder is a startup
 * error, not a silently unwatched library. Only folders registered here may be
 * touched (see sources/index.ts): one dropped from the settings loses access.
 *
 * Off Linux a folder is refused here, at startup, before anything in it is read
 * (see local.ts), unless it is Tidy's own private working folder. opts.byHandle
 * is for tests: pretend the handle-based walk is or isn't available.
 */
export async function registerLocalLibraries(roots: string[], opts: { byHandle?: boolean } = {}): Promise<Library[]> {
  const out: Library[] = [];
  for (const root of roots) {
    const abs = resolve(root);
    assertLocalFolderAllowed(abs, opts.byHandle);
    const s = await stat(abs).catch(() => null);
    if (!s?.isDirectory()) throw new Error(`TIDY_LOCAL_ROOTS: ${abs} is not a folder`);
    const id = `local-${createHash("sha256").update(abs).digest("hex").slice(0, 16)}`;
    upsertLibrary({ id, source: "local", rootPath: abs, siteId: "", displayName: basename(abs) });
    allowLocalRoot(abs);
    const lib = getLibrary(id);
    if (!lib) throw new Error(`failed to register local library ${abs}`);
    out.push(lib);
  }
  return out;
}
