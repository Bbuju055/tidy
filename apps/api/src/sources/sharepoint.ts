/**
 * SharePoint source: a thin adapter over the Graph helpers in ../graph, bound
 * to one document library (drive). Maps Graph's HTTP conflict codes onto the
 * source-neutral errors.
 */
import { config } from "../config";
import {
  GraphError, clearMetadata, downloadContent, getItem, pullDelta, renameItem, writeMetadata, type DriveItem,
} from "../graph";
import { ChangedSinceReadError, NameTakenError, type Source, type SourceItem } from "./types";
import { log } from "../log";

function toSourceItem(item: DriveItem): SourceItem | null {
  if (!item.cTag) return null;
  return { id: item.id, name: item.name, contentTag: item.cTag, changeTag: item.eTag ?? null, size: item.size };
}

export function sharePointSource(driveId: string): Source {
  return {
    async listChanges(cursor) {
      const { items, deltaLink } = await pullDelta(driveId, cursor);
      const out: SourceItem[] = [];
      for (const item of items) {
        // Folders and deletes/moves-out are ignored in v1.
        if (!item.file || item.deleted) continue;
        // Belt-and-suspenders loop-breaker: skip changes our own app made,
        // independent of the cTag assumption the gate relies on.
        if (item.lastModifiedBy?.application?.id === config.clientId) {
          log("info", "sharepoint.own_edit_skipped", { library: driveId, item: item.id });
          continue;
        }
        const s = toSourceItem(item);
        if (!s) {
          log("warn", "sharepoint.no_ctag", { library: driveId, item: item.id });
          continue;
        }
        out.push(s);
      }
      return { items: out, cursor: deltaLink };
    },

    async getItem(itemId) {
      const s = toSourceItem(await getItem(driveId, itemId));
      if (!s) throw new Error(`item ${itemId} has no cTag`);
      return s;
    },

    download: (itemId) => downloadContent(driveId, itemId),

    async rename(itemId, newName, ifMatch) {
      try {
        await renameItem(driveId, itemId, newName, ifMatch);
      } catch (err) {
        if (err instanceof GraphError && err.status === 409) throw new NameTakenError(newName);
        if (err instanceof GraphError && err.status === 412) throw new ChangedSinceReadError();
        throw err;
      }
    },

    writeMetadata: (itemId, fields) => writeMetadata(driveId, itemId, fields),
    clearMetadata: (itemId) => clearMetadata(driveId, itemId),
  };
}
