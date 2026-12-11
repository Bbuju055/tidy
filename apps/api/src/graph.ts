/**
 * Minimal Microsoft Graph client: client-credentials token + typed helpers.
 * Plain fetch, no SDK - the surface we use is small.
 */
import { config } from "./config";
import { METADATA_COLUMNS } from "@tidy/shared";
import { log } from "./log";

const GRAPH = "https://graph.microsoft.com/v1.0";

/** Graph failure with the HTTP status attached, so callers switch on status, not on string matching. */
export class GraphError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = "GraphError";
  }
}

let cachedToken: { value: string; expiresAt: number } | null = null;

export async function getToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;
  const res = await fetch(
    `https://login.microsoftonline.com/${config.tenantId}/oauth2/v2.0/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        scope: "https://graph.microsoft.com/.default",
        grant_type: "client_credentials",
      }),
    },
  );
  if (!res.ok) throw new Error(`Token request failed (${res.status}): ${await res.text()}`);
  const body = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
  return body.access_token;
}

const MAX_RETRIES = 4;

export async function graphFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const url = path.startsWith("https://") ? path : `${GRAPH}${path}`;
  for (let attempt = 0; ; attempt++) {
    const token = await getToken();
    const res = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
    // Graph throttling: honor Retry-After, back off exponentially otherwise.
    if ((res.status === 429 || res.status === 503) && attempt < MAX_RETRIES) {
      const retryAfter = Number(res.headers.get("Retry-After") ?? 0);
      const delayMs = retryAfter > 0 ? retryAfter * 1000 : Math.min(2 ** attempt * 1000, 15_000);
      log("warn", "graph.throttled", { status: res.status, delayMs, attempt: attempt + 1, maxRetries: MAX_RETRIES });
      await new Promise((r) => setTimeout(r, delayMs));
      continue;
    }
    return res;
  }
}

async function graphJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await graphFetch(path, init);
  if (!res.ok) {
    throw new GraphError(res.status, `Graph ${init.method ?? "GET"} ${path} failed (${res.status}): ${await res.text()}`);
  }
  return (await res.json()) as T;
}

// ---------- driveItem shapes (only the fields we read) ----------

export interface DriveItem {
  id: string;
  name: string;
  eTag?: string;
  cTag?: string;
  size?: number;
  file?: { mimeType?: string };
  folder?: object;
  deleted?: { state: string };
  parentReference?: { driveId?: string; id?: string };
  lastModifiedBy?: { application?: { id?: string; displayName?: string }; user?: { displayName?: string } };
}

export interface DeltaPage {
  value: DriveItem[];
  "@odata.nextLink"?: string;
  "@odata.deltaLink"?: string;
}

// ---------- delta ----------

/**
 * Pull all pending delta pages. Returns the changed items and the new deltaLink
 * to persist for the next poll. Pass no deltaLink for the initial full sync.
 *
 * Graph occasionally invalidates a delta link (HTTP 410) and demands a resync.
 * We restart from scratch: the full re-listing is safe because the idempotency
 * gate drops every item whose cTag is already in the ledger.
 */
export async function pullDelta(
  driveId: string,
  deltaLink: string | null,
): Promise<{ items: DriveItem[]; deltaLink: string }> {
  try {
    return await pullDeltaPages(driveId, deltaLink);
  } catch (err) {
    if (err instanceof GraphError && err.status === 410 && deltaLink) {
      log("warn", "graph.delta_expired", { library: driveId });
      return await pullDeltaPages(driveId, null);
    }
    throw err;
  }
}

async function pullDeltaPages(
  driveId: string,
  deltaLink: string | null,
): Promise<{ items: DriveItem[]; deltaLink: string }> {
  let url = deltaLink ?? `/drives/${driveId}/root/delta`;
  const items: DriveItem[] = [];
  for (;;) {
    const page = await graphJson<DeltaPage>(url);
    items.push(...page.value);
    if (page["@odata.nextLink"]) { url = page["@odata.nextLink"]; continue; }
    if (page["@odata.deltaLink"]) return { items, deltaLink: page["@odata.deltaLink"] };
    throw new Error("Delta page had neither nextLink nor deltaLink");
  }
}

// ---------- item operations ----------

export async function getItem(driveId: string, itemId: string): Promise<DriveItem> {
  return graphJson<DriveItem>(`/drives/${driveId}/items/${itemId}`);
}

export async function downloadContent(driveId: string, itemId: string): Promise<ArrayBuffer> {
  const res = await graphFetch(`/drives/${driveId}/items/${itemId}/content`);
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  return res.arrayBuffer();
}

/**
 * Rename a driveItem. `ifMatchETag` makes the rename conditional so we never
 * rename based on stale content (file edited mid-pipeline -> 412, caller re-queues).
 */
export async function renameItem(
  driveId: string,
  itemId: string,
  newName: string,
  ifMatchETag?: string,
): Promise<DriveItem> {
  return graphJson<DriveItem>(`/drives/${driveId}/items/${itemId}`, {
    method: "PATCH",
    headers: ifMatchETag ? { "If-Match": ifMatchETag } : {},
    body: JSON.stringify({ name: newName }),
  });
}

/** Write the pipeline's metadata columns on the item's underlying listItem. */
export async function writeMetadata(
  driveId: string,
  itemId: string,
  fields: { docType?: string; client?: string; docDate?: string; originalName?: string },
): Promise<void> {
  const body: Record<string, string> = {};
  if (fields.docType) body[METADATA_COLUMNS.docType] = fields.docType;
  if (fields.client) body[METADATA_COLUMNS.client] = fields.client;
  if (fields.docDate) body[METADATA_COLUMNS.docDate] = fields.docDate;
  if (fields.originalName) body[METADATA_COLUMNS.originalName] = fields.originalName;
  await graphJson(`/drives/${driveId}/items/${itemId}/listItem/fields`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

/** The PATCH body that empties all four of Tidy's columns. */
export function clearedMetadataFields(): Record<string, null> {
  return Object.fromEntries(Object.values(METADATA_COLUMNS).map((col) => [col, null]));
}

/** Empty Tidy's metadata columns on the item's listItem, as undo does. */
export async function clearMetadata(driveId: string, itemId: string): Promise<void> {
  await graphJson(`/drives/${driveId}/items/${itemId}/listItem/fields`, {
    method: "PATCH",
    body: JSON.stringify(clearedMetadataFields()),
  });
}

/** Upload a small file (spike + tests only; real files arrive via user action). */
export async function uploadSmallFile(
  driveId: string,
  fileName: string,
  content: string | ArrayBuffer,
): Promise<DriveItem> {
  const res = await graphFetch(`/drives/${driveId}/root:/${encodeURIComponent(fileName)}:/content`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: content,
  });
  if (!res.ok) throw new Error(`Upload failed (${res.status}): ${await res.text()}`);
  return (await res.json()) as DriveItem;
}

export async function deleteItem(driveId: string, itemId: string): Promise<void> {
  const res = await graphFetch(`/drives/${driveId}/items/${itemId}`, { method: "DELETE" });
  if (!res.ok && res.status !== 404) throw new Error(`Delete failed (${res.status})`);
}

// ---------- library onboarding ----------

/**
 * Provision the metadata columns on a library's list if they don't exist yet.
 * This runs once, when a library is onboarded.
 * Reached through the drive itself (/drives/{id}/list/columns), so no site id
 * is needed at all.
 */
export async function ensureMetadataColumns(driveId: string): Promise<string[]> {
  const existing = await graphJson<{ value: { name: string }[] }>(
    `/drives/${driveId}/list/columns?$select=name`,
  );
  const have = new Set(existing.value.map((c) => c.name));

  const wanted: { name: string; def: Record<string, unknown> }[] = [
    { name: METADATA_COLUMNS.docType, def: { text: {} } },
    { name: METADATA_COLUMNS.client, def: { text: {} } },
    { name: METADATA_COLUMNS.docDate, def: { text: {} } }, // text, not dateTime: avoids tz ambiguity in v1
    { name: METADATA_COLUMNS.originalName, def: { text: {} } },
  ];

  const created: string[] = [];
  for (const col of wanted) {
    if (have.has(col.name)) continue;
    await graphJson(`/drives/${driveId}/list/columns`, {
      method: "POST",
      body: JSON.stringify({ name: col.name, displayName: col.name, ...col.def }),
    });
    created.push(col.name);
  }
  return created;
}

/**
 * Resolve a drive's display name, for onboarding via the UI. The site id is
 * best-effort: nothing in the pipeline needs it anymore (columns are reached
 * through the drive), so a drive that doesn't expose it stores "".
 */
export async function getDriveInfo(driveId: string): Promise<{ id: string; name: string; siteId: string }> {
  const drive = await graphJson<{ id: string; name: string; sharePointIds?: { siteId?: string } }>(
    `/drives/${driveId}`,
  );
  return { id: drive.id, name: drive.name, siteId: drive.sharePointIds?.siteId ?? "" };
}
