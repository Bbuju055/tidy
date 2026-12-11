/**
 * Local-folder source: watches a directory on this machine, so Tidy can run,
 * be tested and be attacked without a Microsoft 365 tenant.
 *
 * Identity and loop closure mirror SharePoint:
 *  - item id = the file's inode, which survives a rename (Graph item id)
 *  - contentTag = sha256 of the bytes, unchanged by a rename (Graph cTag)
 *  - changeTag = mtime:size, used to make renames conditional (Graph eTag)
 *
 * Renames never overwrite: link() fails with EEXIST when the name is taken,
 * unlike rename(), which silently replaces the other file. rename() is used
 * only when the "taken" name is this same file in a different case.
 *
 * Metadata: a local folder has no columns. The ledger already records the
 * original name and the full classification, so writeMetadata has nothing to do.
 *
 * Locating a file by inode walks the folder. Fine for local mode's purpose
 * (demo, tests, attack lab); not meant for folders with many thousands of files.
 *
 * Links: the folder must not be able to point Tidy outside itself, even when
 * someone who can write in it swaps a file or subfolder for a link mid-scan.
 *  - On Linux (where the container and the demo run), every folder is opened
 *    as a handle, one level at a time, refusing a link (O_NOFOLLOW), and every
 *    name is reached through its folder's handle (/proc/self/fd/N/name). A
 *    subfolder swapped for a link is refused by the kernel, at any moment.
 *    Renames work the same way, so link() and unlink() land in the folder the
 *    handle holds, wherever its path now points.
 *  - Elsewhere (macOS, Windows) there is no such path, and checking a path
 *    before and after using it only narrows the window. So Tidy refuses to
 *    watch a local folder there, before reading or writing anything in it: run
 *    Tidy on Linux, or in its container. The one exception is a private
 *    working folder this process made for itself (private-workdir.ts), which
 *    the try-it samples and the attack lab use; nobody else can enter it, so
 *    the path-based scan below is safe there.
 *  - Reads open the file without following a final link and check, on the open
 *    handle, that it is the very inode the scan saw.
 */
import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { link, lstat, open, readdir, realpath, rename, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { insidePrivateWorkdir } from "./private-workdir";
import { ChangedSinceReadError, NameTakenError, type Source, type SourceItem } from "./types";

interface LocalFile {
  path: string;
  /** Subfolders from the root to the file's folder; empty for a file in the root. */
  dirs: string[];
  ino: string;
  dev: number;
  sig: string;
  size: number;
}

/** Office lock files (~$x.docx) and dotfiles are never documents to rename. */
function isIgnored(name: string): boolean {
  return name.startsWith(".") || name.startsWith("~$");
}

/** Handle-relative paths: Linux only. */
const BY_HANDLE = process.platform === "linux" && existsSync("/proc/self/fd");

/** Whether this machine can watch any local folder (Linux), not only Tidy's own private ones. */
export const LOCAL_FOLDERS_SUPPORTED = BY_HANDLE;

/** Thrown, before anything in the folder is read or written, when the folder cannot be watched safely here. */
export class LocalFolderUnsupportedError extends Error {
  constructor(root: string) {
    super(
      `refusing to watch ${root}: local folders need Linux (or Tidy's container), where every folder is reached ` +
        `through a handle a link cannot redirect. On ${process.platform} a folder others can write could be swapped mid-scan.`,
    );
    this.name = "LocalFolderUnsupportedError";
  }
}

/** Refuse, without touching the folder's contents, unless the handle-based walk is available or the folder is Tidy's own private one. */
export function assertLocalFolderAllowed(root: string, byHandle = BY_HANDLE): void {
  if (byHandle || insidePrivateWorkdir(root)) return;
  throw new LocalFolderUnsupportedError(root);
}
const viaHandle = (fh: FileHandle, name?: string) => (name === undefined ? `/proc/self/fd/${fh.fd}` : `/proc/self/fd/${fh.fd}/${name}`);
const DIR_NOFOLLOW = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

function isCode(err: unknown, ...codes: string[]): boolean {
  return err instanceof Error && "code" in err && codes.includes(String(err.code));
}

/**
 * For tests only: called after a folder is listed and before its subfolders are
 * entered, the moment a swap would matter.
 */
export type WalkHook = (dir: string) => Promise<void> | void;

async function walk(root: string, hook?: WalkHook, byHandle = BY_HANDLE): Promise<LocalFile[]> {
  assertLocalFolderAllowed(root, byHandle);
  return byHandle ? walkByHandle(root, hook) : walkByPath(root, await realpath(root), [], hook);
}

async function walkByHandle(root: string, hook?: WalkHook): Promise<LocalFile[]> {
  const out: LocalFile[] = [];
  async function visit(dir: FileHandle, dirs: string[]): Promise<void> {
    const entries = await readdir(viaHandle(dir), { withFileTypes: true });
    await hook?.(join(root, ...dirs));
    for (const entry of entries) {
      if (isIgnored(entry.name)) continue;
      if (entry.isDirectory()) {
        let child: FileHandle;
        try {
          child = await open(viaHandle(dir, entry.name), DIR_NOFOLLOW);
        } catch (err) {
          if (isCode(err, "ELOOP", "ENOTDIR", "ENOENT")) continue; // swapped for a link, or gone
          throw err;
        }
        try {
          await visit(child, [...dirs, entry.name]);
        } finally {
          await child.close();
        }
      } else if (entry.isFile()) {
        const s = await lstat(viaHandle(dir, entry.name)).catch(() => null);
        if (!s?.isFile()) continue; // swapped for a link or something else since the listing
        out.push({ path: join(root, ...dirs, entry.name), dirs, ino: String(s.ino), dev: s.dev, sig: `${s.mtimeMs}:${s.size}`, size: s.size });
      }
    }
  }
  const top = await open(root, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await visit(top, []);
  } finally {
    await top.close();
  }
  return out;
}

/**
 * Without handle paths, for Tidy's private working folders only (walk() refuses
 * any other): check each subfolder is a real folder inside the root before and
 * after listing it.
 */
async function walkByPath(root: string, realRoot: string, dirs: string[], hook?: WalkHook): Promise<LocalFile[]> {
  const dir = join(root, ...dirs);
  const out: LocalFile[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  await hook?.(dir);
  for (const entry of entries) {
    if (isIgnored(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const before = await lstat(path).catch(() => null);
      if (!before?.isDirectory()) continue; // swapped for a link, or gone
      const inner = await walkByPath(root, realRoot, [...dirs, entry.name]);
      const after = await lstat(path).catch(() => null);
      if (!after?.isDirectory() || after.ino !== before.ino || after.dev !== before.dev) continue;
      if (!(await isInside(realRoot, path))) continue;
      out.push(...inner);
    } else if (entry.isFile()) {
      const s = await lstat(path).catch(() => null);
      if (!s?.isFile()) continue; // swapped for a link or something else since readdir
      out.push({ path, dirs, ino: String(s.ino), dev: s.dev, sig: `${s.mtimeMs}:${s.size}`, size: s.size });
    }
  }
  return out;
}

async function isInside(realRoot: string, dir: string): Promise<boolean> {
  const real = await realpath(dir).catch(() => null);
  return real !== null && (real === realRoot || real.startsWith(realRoot + sep));
}

/** Open the file's folder one level at a time from the root, refusing a link at every level. */
async function openFolder(root: string, dirs: string[]): Promise<FileHandle> {
  let fh = await open(root, constants.O_RDONLY | constants.O_DIRECTORY);
  for (const name of dirs) {
    let next: FileHandle;
    try {
      next = await open(viaHandle(fh, name), DIR_NOFOLLOW);
    } catch (err) {
      await fh.close();
      if (isCode(err, "ELOOP", "ENOTDIR")) throw new SwappedError(`folder ${name}`);
      throw err;
    }
    await fh.close();
    fh = next;
  }
  return fh;
}

/** Thrown when a file or folder changed into a link, or into another file, after the walk. */
export class SwappedError extends Error {
  constructor(what: string) {
    super(`refusing: ${what} changed after the folder was read (a link or another file in its place)`);
    this.name = "SwappedError";
  }
}

/**
 * Open the file the walk saw, never a link put in its place: O_NOFOLLOW refuses
 * a final link, and the handle's inode must be the walked one, which also rules
 * out a subfolder swapped for a link to somewhere else.
 */
export async function openWalked(f: Pick<LocalFile, "path" | "ino" | "dev">) {
  let fh;
  try {
    fh = await open(f.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ELOOP") throw new SwappedError(basename(f.path));
    throw err;
  }
  const s = await fh.stat();
  if (!s.isFile() || String(s.ino) !== f.ino || s.dev !== f.dev) {
    await fh.close();
    throw new SwappedError(basename(f.path));
  }
  return fh;
}

/** Streamed from the checked handle, so a large file is never held in memory just to fingerprint it. */
async function sha256(f: LocalFile): Promise<string> {
  const fh = await openWalked(f);
  try {
    const hash = createHash("sha256");
    for await (const chunk of fh.readableWebStream()) hash.update(new Uint8Array(chunk as ArrayBuffer));
    return `sha256:${hash.digest("hex")}`;
  } finally {
    await fh.close();
  }
}

async function toSourceItem(f: LocalFile): Promise<SourceItem> {
  return { id: f.ino, name: basename(f.path), contentTag: await sha256(f), changeTag: f.sig, size: f.size };
}

/** The folder must still resolve to a place inside the root: no subfolder swapped for a link. */
export async function assertInside(realRoot: string, dir: string): Promise<void> {
  if (!(await isInside(realRoot, dir))) throw new SwappedError(`folder ${basename(dir)}`);
}

/** The name must still be the walked file itself, not a link or another file. */
async function assertSame(path: string, f: Pick<LocalFile, "ino" | "dev">): Promise<void> {
  const s = await lstat(path);
  if (!s.isFile() || String(s.ino) !== f.ino || s.dev !== f.dev) throw new SwappedError(basename(path));
}

/**
 * Every operation starts with a walk, and the walk refuses an unsupported folder
 * before listing it. opts are for tests: a hook at the swap point, and forcing
 * the path-based scan used off Linux.
 */
export function localSource(root: string, opts: { walkHook?: WalkHook; byHandle?: boolean } = {}): Source {
  let realRootP: Promise<string> | null = null;
  const realRoot = () => (realRootP ??= realpath(root));

  async function find(itemId: string): Promise<LocalFile> {
    const f = (await walk(root, opts.walkHook, opts.byHandle)).find((x) => x.ino === itemId);
    if (!f) throw new Error(`no file with id ${itemId} under ${root}`);
    return f;
  }

  return {
    /** cursor = JSON map of inode -> mtime:size from the previous scan; only differences are hashed. */
    async listChanges(cursor) {
      const seen: Record<string, string> = cursor ? (JSON.parse(cursor) as Record<string, string>) : {};
      const next: Record<string, string> = {};
      const items: SourceItem[] = [];
      for (const f of await walk(root, opts.walkHook, opts.byHandle)) {
        next[f.ino] = f.sig;
        if (seen[f.ino] !== f.sig) items.push(await toSourceItem(f));
      }
      return { items, cursor: JSON.stringify(next) };
    },

    async getItem(itemId) {
      return toSourceItem(await find(itemId));
    },

    async download(itemId) {
      const fh = await openWalked(await find(itemId));
      try {
        const buf = await fh.readFile();
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
      } finally {
        await fh.close();
      }
    },

    async rename(itemId, newName, ifMatch) {
      const f = await find(itemId);
      if (ifMatch !== undefined && f.sig !== ifMatch) throw new ChangedSinceReadError();

      // The name is sanitized upstream; this is the filesystem boundary, so check
      // again that the target stays in the same folder (no separators, no "..").
      const dir = dirname(f.path);
      const target = join(dir, newName);
      if (!newName || newName === "." || newName === ".." || dirname(target) !== dir || basename(target) !== newName) {
        throw new Error(`refusing rename outside the file's folder: ${JSON.stringify(newName)}`);
      }

      if (opts.byHandle ?? BY_HANDLE) {
        // Every step goes through the folder's handle: the link and the unlink
        // land in this folder even if its path is swapped for a link meanwhile.
        const folder = await openFolder(root, f.dirs);
        try {
          const from = viaHandle(folder, basename(f.path));
          const to = viaHandle(folder, newName);
          await assertSame(from, f);
          try {
            await link(from, to);
          } catch (err) {
            if (!isCode(err, "EEXIST")) throw err;
            const t = await lstat(to);
            if (!t.isFile() || String(t.ino) !== f.ino) throw new NameTakenError(newName);
            await rename(from, to);
            return;
          }
          await unlink(from);
        } finally {
          await folder.close();
        }
        return;
      }

      // Without handle paths (private working folders only): check right before
      // touching anything that the folder is still Tidy's own private one, still
      // inside the root, and that the name is still the walked file.
      assertLocalFolderAllowed(root, false);
      const inside = await realRoot();
      await assertInside(inside, dir);
      await assertSame(f.path, f);

      try {
        await link(f.path, target);
      } catch (err) {
        if (!isCode(err, "EEXIST")) throw err;
        // On a case-insensitive disk a name differing only in case "exists"
        // because it is this same file. Renaming a file onto itself is safe.
        const t = await lstat(target);
        if (!t.isFile() || String(t.ino) !== f.ino) throw new NameTakenError(newName);
        await rename(f.path, target);
        return;
      }
      // Check again before removing the old name. If the folder moved under us,
      // stop and remove nothing: a path that now leads elsewhere is not ours to unlink.
      await assertInside(inside, dir);
      await assertSame(target, f);
      await unlink(f.path);
    },

    async writeMetadata() {
      // See header: local folders keep metadata in the ledger only.
    },

    async clearMetadata() {
      // Nothing was written to the folder, so there is nothing to clear.
    },
  };
}
