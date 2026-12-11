/**
 * PHASE 0 SPIKE - prove the linchpin before building on it.
 *
 * The entire loop closure rests on one untested assumption:
 *   renaming a file and writing metadata columns must NOT change its cTag.
 * If either write bumps cTag, the idempotency gate won't recognize our own edit
 * and the pipeline loops on itself.
 *
 * This script, against a real test library:
 *   1. uploads a scratch file, records eTag/cTag
 *   2. renames it (PATCH),           records eTag/cTag
 *   3. writes metadata columns,      records eTag/cTag
 *   4. prints a verdict - and whether lastModifiedBy carries our app id
 *      (the belt-and-suspenders loop-breaker)
 *   5. deletes the scratch file
 *
 * Run:  bun run spike   (needs TENANT_ID/CLIENT_ID/CLIENT_SECRET + SPIKE_DRIVE_ID in .env)
 */
import { config, hasGraphCredentials } from "../src/config";
import {
  deleteItem, ensureMetadataColumns, getItem, renameItem, uploadSmallFile, writeMetadata,
} from "../src/graph";

const driveId = Bun.env.SPIKE_DRIVE_ID ?? "";

if (!hasGraphCredentials() || !driveId) {
  console.error(
    "Missing configuration. Set in .env:\n" +
    "  TENANT_ID, CLIENT_ID, CLIENT_SECRET  (Entra app, app-only, Sites.Selected granted on the test site)\n" +
    "  SPIKE_DRIVE_ID                       (the test library)\n",
  );
  process.exit(1);
}

interface Snapshot { step: string; name: string; eTag?: string; cTag?: string }
const snapshots: Snapshot[] = [];

function snap(step: string, item: { name: string; eTag?: string; cTag?: string }): void {
  snapshots.push({ step, name: item.name, eTag: item.eTag, cTag: item.cTag });
}

const stamp = Date.now().toString(36);
const fileName = `ctag-spike-${stamp}.txt`;
let itemId: string | null = null;

try {
  console.log("0. ensuring metadata columns exist (library onboarding step)…");
  const created = await ensureMetadataColumns(driveId);
  console.log(created.length ? `   created: ${created.join(", ")}` : "   all columns already present");

  console.log(`1. uploading ${fileName}…`);
  const uploaded = await uploadSmallFile(driveId, fileName, "cTag stability spike. Safe to delete.");
  itemId = uploaded.id;
  snap("upload", uploaded);

  console.log("2. renaming…");
  await renameItem(driveId, itemId, `ctag-spike-${stamp}-renamed.txt`);
  snap("after rename", await getItem(driveId, itemId));

  console.log("3. writing metadata columns…");
  await writeMetadata(driveId, itemId, {
    docType: "SpikeTest", client: "Internal", docDate: "2026-01-01", originalName: fileName,
  });
  snap("after metadata", await getItem(driveId, itemId));

  const after = await getItem(driveId, itemId);
  const ownEdit = after.lastModifiedBy?.application?.id === config.clientId;

  console.log("\n──────── RESULTS ────────");
  console.table(snapshots);

  const cTags = snapshots.map((s) => s.cTag);
  const stableAcrossRename = cTags[0] === cTags[1];
  const stableAcrossMetadata = cTags[1] === cTags[2];

  console.log(`cTag stable across rename:         ${stableAcrossRename ? "YES ✓" : "NO ✗"}`);
  console.log(`cTag stable across metadata write: ${stableAcrossMetadata ? "YES ✓" : "NO ✗"}`);
  console.log(`lastModifiedBy carries our app id: ${ownEdit ? "YES ✓ (backup loop-breaker works)" : "NO ✗"}`);
  console.log("");

  if (stableAcrossRename && stableAcrossMetadata) {
    console.log("VERDICT: the idempotency gate design holds. Build on it.");
  } else if (ownEdit) {
    console.log("VERDICT: cTag is NOT stable - fall back to lastModifiedBy app-id filtering as the primary loop-breaker.");
  } else {
    console.log("VERDICT: NEITHER loop-breaker holds. Stop and redesign the gate before Phase 1.");
  }
} finally {
  if (itemId) {
    console.log("\ncleaning up scratch file…");
    await deleteItem(driveId, itemId).catch((e) => console.warn("cleanup failed:", e));
  }
}
