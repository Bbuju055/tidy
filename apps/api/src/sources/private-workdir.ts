/**
 * Private working folders: the one exception to "local folders need Linux".
 *
 * Off Linux there is no way to reach a name through a folder handle, so a
 * scan of a folder that someone else can write could be raced (see local.ts).
 * Tidy refuses such folders. The try-it samples and the attack lab still need
 * a local folder on a developer's Mac, and they only ever use a folder this
 * process made for itself, readable and writable by its own user alone. Nobody
 * else can enter it, so nobody else can swap anything inside it.
 *
 * The exception cannot be switched on by settings: a folder counts only if
 * this process created it here, in this run, and it is still a real folder
 * owned by this user with no access for anyone else.
 */
import { chmodSync, lstatSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

const made = new Set<string>();

/** Make a fresh folder only this user can enter, and remember it for this run. Returns its real path. */
export function makePrivateWorkdir(prefix: string): string {
  if (!/^[a-z0-9-]+$/.test(prefix)) throw new Error(`private workdir prefix must be lowercase letters, digits and dashes: ${prefix}`);
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  const real = realpathSync(dir);
  made.add(real);
  return real;
}

/** Whether a path is inside a private folder this process made, which is still private now. */
export function insidePrivateWorkdir(path: string): boolean {
  const uid = process.getuid?.();
  if (uid === undefined) return false; // no owner to check (Windows): never private
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return false;
  }
  for (const dir of made) {
    if (real !== dir && !real.startsWith(dir + sep)) continue;
    try {
      const s = lstatSync(dir);
      return s.isDirectory() && s.uid === uid && (s.mode & 0o077) === 0;
    } catch {
      return false;
    }
  }
  return false;
}
