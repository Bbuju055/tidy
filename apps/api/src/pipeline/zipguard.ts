/**
 * A .docx is a zip. A few kilobytes of zip can inflate to gigabytes (a "zip
 * bomb"), and the parser would try to hold all of it in memory. So before any
 * parser sees a .docx, Tidy inflates every entry itself with a hard cap on the
 * output: the zip's own size fields are never trusted, since an attacker writes
 * them. Anything over the cap, or anything this check can't read plainly, is
 * refused and goes to review.
 */
import { inflateRawSync } from "node:zlib";

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

export interface ZipLimits {
  /** All entries together, inflated. */
  maxTotalBytes: number;
  maxEntries: number;
}

/** Returns why the zip is refused, or null when it is within the limits. */
export function zipTooBig(bytes: Uint8Array, limits: ZipLimits): string | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);

  // The end-of-central-directory record sits in the last 22 + 65535 bytes.
  let eocd = -1;
  for (let i = bytes.byteLength - 22; i >= Math.max(0, bytes.byteLength - 22 - 0xffff); i--) {
    if (u32(i) === EOCD) { eocd = i; break; }
  }
  if (eocd < 0) return "not a readable zip";
  const entries = u16(eocd + 10);
  let at = u32(eocd + 16);
  if (entries === 0xffff || at === 0xffffffff) return "zip64 archives are not accepted";
  if (entries > limits.maxEntries) return `too many parts (${entries} > ${limits.maxEntries})`;

  let total = 0;
  for (let n = 0; n < entries; n++) {
    if (at + 46 > bytes.byteLength || u32(at) !== CENTRAL) return "zip directory is damaged";
    const method = u16(at + 10);
    const compressed = u32(at + 20);
    const nameLen = u16(at + 28);
    const extraLen = u16(at + 30);
    const commentLen = u16(at + 32);
    const localAt = u32(at + 42);
    at += 46 + nameLen + extraLen + commentLen;

    if (compressed === 0xffffffff || localAt === 0xffffffff) return "zip64 archives are not accepted";
    if (localAt + 30 > bytes.byteLength || u32(localAt) !== LOCAL) return "zip entry is damaged";
    const dataAt = localAt + 30 + u16(localAt + 26) + u16(localAt + 28);
    if (dataAt + compressed > bytes.byteLength) return "zip entry runs past the end of the file";
    const data = bytes.subarray(dataAt, dataAt + compressed);

    const room = limits.maxTotalBytes - total;
    if (method === 0) {
      total += data.byteLength;
    } else if (method === 8) {
      try {
        total += inflateRawSync(data, { maxOutputLength: room + 1 }).byteLength;
      } catch (err) {
        if (err instanceof RangeError) return `unzips to more than ${Math.round(limits.maxTotalBytes / 1e6)} MB`;
        return "zip entry does not inflate";
      }
    } else {
      return `zip compression method ${method} is not accepted`;
    }
    if (total > limits.maxTotalBytes) return `unzips to more than ${Math.round(limits.maxTotalBytes / 1e6)} MB`;
  }
  return null;
}

/**
 * The inflated bytes of one entry, or null if the zip has no such entry or it
 * cannot be read. Call only on a zip that zipTooBig has passed, so the sizes
 * are already bounded.
 */
export function readZipEntry(bytes: Uint8Array, wanted: string): Uint8Array | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  let eocd = -1;
  for (let i = bytes.byteLength - 22; i >= Math.max(0, bytes.byteLength - 22 - 0xffff); i--) {
    if (u32(i) === EOCD) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const entries = u16(eocd + 10);
  let at = u32(eocd + 16);
  for (let n = 0; n < entries; n++) {
    if (at + 46 > bytes.byteLength || u32(at) !== CENTRAL) return null;
    const method = u16(at + 10);
    const compressed = u32(at + 20);
    const nameLen = u16(at + 28);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLen));
    const localAt = u32(at + 42);
    at += 46 + nameLen + u16(at + 30) + u16(at + 32);
    if (name !== wanted) continue;
    if (localAt + 30 > bytes.byteLength || u32(localAt) !== LOCAL) return null;
    const dataAt = localAt + 30 + u16(localAt + 26) + u16(localAt + 28);
    const data = bytes.subarray(dataAt, dataAt + compressed);
    try {
      return method === 0 ? data : method === 8 ? new Uint8Array(inflateRawSync(data)) : null;
    } catch {
      return null;
    }
  }
  return null;
}
