/**
 * SharePoint filename legality. A model-generated descriptor can contain
 * anything - this is the guard between classify and apply.
 */

// Characters SharePoint Online rejects in file names.
const FORBIDDEN = /["*:<>?/\\|#%]/g;
// Full decoded server-relative path limit is 400 chars; keep the *name* well under it.
const MAX_NAME_LENGTH = 180;

export function sanitizeFileName(name: string): string {
  let out = name.replace(FORBIDDEN, "-");
  out = out.replace(/\s+/g, " ").trim();
  // No leading/trailing dots or spaces; no names ending in a dot.
  out = out.replace(/^[. ]+|[. ]+$/g, "");
  if (out.length > MAX_NAME_LENGTH) {
    const dot = out.lastIndexOf(".");
    const ext = dot > 0 ? out.slice(dot) : "";
    out = out.slice(0, MAX_NAME_LENGTH - ext.length) + ext;
  }
  return out;
}

/** "report.docx" -> ".docx" (lowercased), "" when there is no extension. */
export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

/** "name.docx" + 2 -> "name (2).docx" - collision suffix. */
export function withCollisionSuffix(name: string, n: number): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return `${name} (${n})`;
  return `${name.slice(0, dot)} (${n})${name.slice(dot)}`;
}
