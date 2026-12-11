/**
 * Undo on a SharePoint library puts the original name back and clears Tidy's
 * metadata columns, so the file looks untouched. Graph is stubbed.
 */
import { beforeEach, expect, mock, test } from "bun:test";
import { METADATA_COLUMNS } from "@tidy/shared";

const ops: string[] = [];
let failClear = false;
const live = { name: "2026-01-14_Halvenor_PressRelease_Phase2-Topline_v1.docx", cTag: "ctag-1", eTag: "etag-1" };

// Keep every other export real, so files that import graph.ts after this one still load.
const realGraph = { ...(await import("../src/graph")) };
mock.module("../src/graph", () => ({
  ...realGraph,
  getItem: async (_drive: string, id: string) => ({ id, name: live.name, cTag: live.cTag, eTag: live.eTag, file: {} }),
  renameItem: async (_drive: string, _id: string, name: string) => { ops.push(`rename ${name}`); live.name = name; },
  clearMetadata: async () => {
    if (failClear) throw new Error("Graph PATCH failed (503)");
    ops.push("clear metadata");
  },
}));

const { upsertLibrary, insertLedgerEntry, updateLedgerEntry, getLedgerEntry } = await import("../src/db");
const { clearedMetadataFields } = await import("../src/graph");
const { asAdmin } = await import("./admin");

function renamedEntry(): number {
  live.name = "2026-01-14_Halvenor_PressRelease_Phase2-Topline_v1.docx";
  upsertLibrary({ id: "drive-u", source: "sharepoint", siteId: "site", displayName: "U", dryRun: false });
  const id = insertLedgerEntry({ driveId: "drive-u", itemId: `item-${Math.random()}`, cTag: "ctag-1", eTag: "etag-1", status: "seen", originalName: "PR draft.docx" });
  updateLedgerEntry(id, { status: "applied", finalName: live.name });
  return id;
}

beforeEach(() => { ops.length = 0; failClear = false; });

test("undo renames back, then clears the metadata columns", async () => {
  const id = renamedEntry();
  const res = await asAdmin(`/activity/${id}/undo`, { method: "POST" });
  expect(res.status).toBe(200);
  expect(ops).toEqual(["rename PR draft.docx", "clear metadata"]);
  expect(getLedgerEntry(id)?.status).toBe("undone");
});

test("if clearing the columns fails, the name stays restored and the failure is recorded and reported", async () => {
  const id = renamedEntry();
  failClear = true;
  const res = await asAdmin(`/activity/${id}/undo`, { method: "POST" });
  expect(res.status).toBe(502);
  expect(ops).toEqual(["rename PR draft.docx"]);
  expect(getLedgerEntry(id)).toMatchObject({ status: "undone" });
  expect(getLedgerEntry(id)?.error).toContain("clearing Tidy's columns failed");
});

test("clearing sets all four of Tidy's columns to empty", () => {
  expect(clearedMetadataFields()).toEqual({
    [METADATA_COLUMNS.docType]: null,
    [METADATA_COLUMNS.client]: null,
    [METADATA_COLUMNS.docDate]: null,
    [METADATA_COLUMNS.originalName]: null,
  });
});
