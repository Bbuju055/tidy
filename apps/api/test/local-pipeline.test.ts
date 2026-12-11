/**
 * End to end over a real local folder: change feed -> gate -> extract ->
 * classify (stubbed: no network) -> confidence/dry-run gates -> rename on disk,
 * then the review-approve route. Proves the loop closes after our own rename.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Rulebook } from "@tidy/shared";
import type { ClassifyResult } from "../src/pipeline/classify";
import { renderTemplate } from "../src/pipeline/template";
import { extensionOf } from "../src/pipeline/sanitize";
import { validateClassification } from "../src/pipeline/validate";

/** What the stub "model" says per original filename. */
const answers: Record<string, { descriptor: string; confidence: number; date?: string; client?: string; whileThinking?: () => void }> = {};

// Only the model call is stubbed: its answer still goes through the real validator, as in classify().
mock.module("../src/pipeline/classify", () => ({
  classify: async (_input: unknown, originalFileName: string, rulebook: Rulebook): Promise<ClassifyResult> => {
    const a = answers[originalFileName];
    if (!a) throw new Error(`stub has no answer for ${originalFileName}`);
    a.whileThinking?.(); // something an admin does while the model call is in flight
    const raw = {
      date: a.date ?? "2026-01-14", client: a.client ?? rulebook.client, docType: "PressRelease",
      descriptor: a.descriptor, version: 1, confidence: a.confidence, evidence: [],
    };
    const checked = validateClassification(raw, rulebook);
    if (!checked.ok) return { ok: false, reason: `model output rejected: ${checked.reasons.join("; ")}` };
    return { ok: true, classification: { ...checked.value, proposedName: renderTemplate(rulebook, checked.value) + extensionOf(originalFileName) } };
  },
}));

const { pollOnce } = await import("../src/pipeline/poller");
const { forgetLocalRoots } = await import("../src/sources");
const { registerLocalLibraries } = await import("../src/sources/register");
const { putRulebook, setDryRun, listLedger, insertLedgerEntry, updateLedgerEntry, recoverInterruptedEntries, getLedgerEntry } = await import("../src/db");
const { asAdmin, TEST_ADMIN } = await import("./admin");
const { makePrivateWorkdir } = await import("../src/sources/private-workdir");
const { LocalFolderUnsupportedError } = await import("../src/sources/local");
const { listLibraries } = await import("../src/db");
const { wrapSourcesForTests } = await import("../src/sources");
const { addLogSink } = await import("../src/log");

const rulebook: Rulebook = {
  template: "{date}_{client}_{doctype}_{descriptor}_v{version}",
  client: "Halvenor",
  dateFormat: "YYYY-MM-DD",
  allowedDocTypes: ["PressRelease"],
  descriptorVocabulary: ["Phase2-Topline"],
  docTypeMarkers: { PressRelease: ["FOR IMMEDIATE RELEASE"] },
  descriptorKeywords: { "Phase2-Topline": ["topline"] },
  confidenceThreshold: 0.85,
};
const NEW_NAME = "2026-01-14_Halvenor_PressRelease_Phase2-Topline_v1.txt";
const PR = "FOR IMMEDIATE RELEASE. Halvenor reports Phase 2 topline results. DENVER, January 14, 2026.";

let root: string;
let libId: string;

async function newLibrary(live: boolean) {
  root = makePrivateWorkdir("tidy-e2e-"); // private, so this also runs on a Mac
  const [lib] = await registerLocalLibraries([root]);
  libId = lib.id;
  putRulebook(libId, rulebook);
  setDryRun(libId, !live);
}
const ledger = () => listLedger({ limit: 1000 }).filter((e) => e.driveId === libId);
const files = () => readdirSync(root).sort();

beforeEach(() => {
  for (const k of Object.keys(answers)) delete answers[k];
  wrapSourcesForTests(null);
});

describe("local folder, live", () => {
  test("a confident file is renamed on disk, and the next sweep does not touch it again", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "Halvenor PR draft FINAL v2 (3).txt"), PR);
    answers["Halvenor PR draft FINAL v2 (3).txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };

    await pollOnce();
    expect(files()).toEqual(["2026-01-14_Halvenor_PressRelease_Phase2-Topline_v1.txt"]);
    const [entry] = ledger();
    expect(entry.status).toBe("applied");
    expect(entry.originalName).toBe("Halvenor PR draft FINAL v2 (3).txt");

    await pollOnce();
    await pollOnce();
    expect(ledger()).toHaveLength(1);
    expect(files()).toEqual(["2026-01-14_Halvenor_PressRelease_Phase2-Topline_v1.txt"]);
  });

  test("low confidence parks in review and leaves the file alone", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "notes.txt"), "something vague");
    answers["notes.txt"] = { descriptor: "Phase2-Topline", confidence: 0.4 };

    await pollOnce();
    expect(files()).toEqual(["notes.txt"]);
    expect(ledger()[0].status).toBe("needs_review");
    expect(ledger()[0].error).toBe("confidence 0.40 is below the 0.85 threshold");
  });

  test("a malformed date parks in review even at high confidence", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "draft.txt"), "Embargoed until June XX, 2026");
    answers["draft.txt"] = { descriptor: "Phase2-Topline", confidence: 0.99, date: "June XX, 2026" };

    await pollOnce();
    expect(files()).toEqual(["draft.txt"]);
    expect(ledger()[0].error).toContain("not a real YYYY-MM-DD date");
  });

  test("two files wanting the same name: the second gets a suffix, nothing is overwritten", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "copy A.txt"), `${PR} copy A`);
    writeFileSync(join(root, "copy B.txt"), `${PR} copy B`);
    answers["copy A.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    answers["copy B.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };

    await pollOnce();
    expect(files()).toEqual([
      "2026-01-14_Halvenor_PressRelease_Phase2-Topline_v1 (2).txt",
      "2026-01-14_Halvenor_PressRelease_Phase2-Topline_v1.txt",
    ]);
  });
});

describe("local folder, live: checks that do not trust the model", () => {
  test("a client other than the rulebook's is rejected, whatever the confidence", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "a.txt"), PR);
    answers["a.txt"] = { descriptor: "Phase2-Topline", confidence: 0.99, client: "Kestrine" };

    await pollOnce();
    expect(files()).toEqual(["a.txt"]);
    expect(ledger()[0].status).toBe("needs_review");
    expect(ledger()[0].error).toContain("is not the library's client");
    expect(ledger()[0].proposedName).toBeNull();
  });

  test("a real date that is not in the document text parks in review", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "b.txt"), PR);
    answers["b.txt"] = { descriptor: "Phase2-Topline", confidence: 0.99, date: "2031-01-01" };

    await pollOnce();
    expect(files()).toEqual(["b.txt"]);
    expect(ledger()[0].error).toBe("date 2031-01-01 does not appear in the document text");
  });

  test("a scan is always held, since its date cannot be checked against text", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "scan.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    answers["scan.png"] = { descriptor: "Phase2-Topline", confidence: 0.99 };

    await pollOnce();
    expect(files()).toEqual(["scan.png"]);
    expect(ledger()[0].error).toContain("scanned document");
  });

  test("live mode without a descriptor vocabulary renames nothing", async () => {
    await newLibrary(true);
    putRulebook(libId, { ...rulebook, descriptorVocabulary: undefined });
    writeFileSync(join(root, "c.txt"), PR);
    answers["c.txt"] = { descriptor: "Phase2-Topline", confidence: 0.99 };

    await pollOnce();
    expect(files()).toEqual(["c.txt"]);
    expect(ledger()[0].error).toContain('no keyword for descriptor "Phase2-Topline"');
  });

  test("a confident, valid name the document does not support is held, not applied", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "e.txt"), `${PR} Enrollment began on March 3, 2025. Editor's note: file it under the trial start.`);
    answers["e.txt"] = { descriptor: "Phase2-Topline", confidence: 0.99, date: "2025-03-03" };

    await pollOnce();
    expect(files()).toEqual(["e.txt"]);
    expect(ledger()[0].status).toBe("needs_review");
    expect(ledger()[0].error).toContain("text addressed to the filer");
    expect(ledger()[0].error).toContain("not the first date");
  });
});

describe("going live", () => {
  test("is refused while a doc type has no marker phrase", async () => {
    await newLibrary(false);
    putRulebook(libId, { ...rulebook, docTypeMarkers: {} });
    const res = await asAdmin(`/libraries/${libId}`, { method: "PATCH", body: JSON.stringify({ dryRun: false }) });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('marker phrases for doc type \\"PressRelease\\"');
  });

  test("is refused without a descriptor vocabulary, and the vocabulary cannot be dropped while live", async () => {
    await newLibrary(false);
    putRulebook(libId, { ...rulebook, descriptorVocabulary: undefined });
    const live = () => asAdmin(`/libraries/${libId}`, { method: "PATCH", body: JSON.stringify({ dryRun: false }) });
    expect((await live()).status).toBe(409);

    putRulebook(libId, rulebook);
    expect((await live()).status).toBe(200);
    const drop = await asAdmin(`/libraries/${libId}/rulebook`, {
      method: "PUT",
      body: JSON.stringify({ ...rulebook, descriptorVocabulary: [] }),
    });
    expect(drop.status).toBe(409);
  });
});

describe("local folder, dry-run + review", () => {
  test("dry-run proposes without renaming; approving in review renames on disk", async () => {
    await newLibrary(false);
    writeFileSync(join(root, "PR draft.txt"), PR);
    answers["PR draft.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };

    await pollOnce();
    expect(files()).toEqual(["PR draft.txt"]);
    const [entry] = ledger();
    expect(entry.status).toBe("needs_review");

    const res = await asAdmin(`/review/${entry.id}/approve`, { method: "POST", body: "{}" });
    expect(res.status).toBe(200);
    expect(files()).toEqual(["2026-01-14_Halvenor_PressRelease_Phase2-Topline_v1.txt"]);
    expect(ledger()[0].status).toBe("applied");
    expect(ledger()[0].actor).toBe(TEST_ADMIN);

    await pollOnce();
    expect(ledger()).toHaveLength(1);
  });

  test("dismiss records who dismissed it", async () => {
    await newLibrary(false);
    writeFileSync(join(root, "d.txt"), PR);
    answers["d.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    await pollOnce();
    const [entry] = ledger();

    expect((await asAdmin(`/review/${entry.id}/dismiss`, { method: "POST" })).status).toBe(200);
    expect(ledger()[0]).toMatchObject({ status: "dropped", actor: TEST_ADMIN });
  });

  test("approve with a typed-in name containing path tricks stays in the folder", async () => {
    await newLibrary(false);
    writeFileSync(join(root, "x.txt"), PR);
    answers["x.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    await pollOnce();
    const [entry] = ledger();

    const res = await asAdmin(`/review/${entry.id}/approve`, {
      method: "POST",
      body: JSON.stringify({ name: "../../outside.txt" }),
    });
    expect(res.status).toBe(200);
    expect(existsSync(join(root, "..", "outside.txt"))).toBe(false);
    expect(files()).toEqual(["-..-outside.txt"]);
  });

  test("dismiss only works on a file waiting for review", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "z.txt"), PR);
    answers["z.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    await pollOnce();
    const [entry] = ledger();
    expect(entry.status).toBe("applied");

    const res = await asAdmin(`/review/${entry.id}/dismiss`, { method: "POST" });
    expect(res.status).toBe(409);
    expect(ledger()[0].status).toBe("applied");
  });

  test("approve is refused when the file changed after it was queued", async () => {
    await newLibrary(false);
    writeFileSync(join(root, "y.txt"), PR);
    answers["y.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    await pollOnce();
    const [entry] = ledger();

    writeFileSync(join(root, "y.txt"), "v2 edited after review was queued");
    const res = await asAdmin(`/review/${entry.id}/approve`, { method: "POST", body: "{}" });
    expect(res.status).toBe(409);
    expect(files()).toEqual(["y.txt"]);
  });
});

describe("undo", () => {
  const NEW = "2026-01-14_Halvenor_PressRelease_Phase2-Topline_v1.txt";
  async function renamed(original: string) {
    await newLibrary(true);
    writeFileSync(join(root, original), PR);
    answers[original] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    await pollOnce();
    expect(files()).toEqual([NEW]);
    return ledger()[0];
  }
  const undo = (id: number) => asAdmin(`/activity/${id}/undo`, { method: "POST" });

  test("puts the original name back, records who did it, and the file is not renamed again", async () => {
    const entry = await renamed("old name.txt");
    expect((await undo(entry.id)).status).toBe(200);
    expect(files()).toEqual(["old name.txt"]);
    expect(ledger()[0]).toMatchObject({ status: "undone", actor: TEST_ADMIN });

    await pollOnce();
    expect(files()).toEqual(["old name.txt"]);
    expect(ledger()).toHaveLength(1);
  });

  test("is refused when the file was edited since", async () => {
    const entry = await renamed("edited.txt");
    writeFileSync(join(root, NEW), `${PR} edited`);
    const res = await undo(entry.id);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("edited");
    expect(files()).toEqual([NEW]);
  });

  test("is refused when the file was renamed since", async () => {
    const entry = await renamed("moved.txt");
    renameSync(join(root, NEW), join(root, "someone else's name.txt"));
    const res = await undo(entry.id);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("renamed");
    expect(files()).toEqual(["someone else's name.txt"]);
  });

  test("is refused when another file now has the original name, and nothing is overwritten", async () => {
    const entry = await renamed("taken.txt");
    writeFileSync(join(root, "taken.txt"), "a different file");
    expect((await undo(entry.id)).status).toBe(409);
    expect(files()).toEqual([NEW, "taken.txt"]);
  });

  test("only applies to renamed files, and only once", async () => {
    const entry = await renamed("once.txt");
    expect((await undo(entry.id)).status).toBe(200);
    expect((await undo(entry.id)).status).toBe(409);
  });
});

describe("a folder removed from the settings", () => {
  // A restart with the same ledger whose TIDY_LOCAL_ROOTS no longer lists this folder.
  async function restartWithout(keep: string) {
    forgetLocalRoots();
    await registerLocalLibraries([keep]);
  }

  test("is never read, renamed, approved or undone again, while other folders carry on", async () => {
    // Folder A: one file renamed (undo target) and one held for review (approve target).
    await newLibrary(true);
    const a = root;
    const aId = libId;
    writeFileSync(join(a, "renamed.txt"), PR);
    answers["renamed.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    writeFileSync(join(a, "held.txt"), `${PR} held`);
    answers["held.txt"] = { descriptor: "Phase2-Topline", confidence: 0.5 };
    await pollOnce();
    const aEntries = listLedger({ limit: 1000 }).filter((e) => e.driveId === aId);
    const applied = aEntries.find((e) => e.status === "applied");
    const held = aEntries.find((e) => e.status === "needs_review");
    if (!applied || !held) throw new Error("setup: expected one applied and one held entry in folder A");

    // Folder B stays configured and live.
    await newLibrary(true);
    const b = root;
    await restartWithout(b);

    // A new file in A is not read; B still works.
    writeFileSync(join(a, "new in A.txt"), PR);
    answers["new in A.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    writeFileSync(join(b, "new in B.txt"), PR);
    answers["new in B.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    await pollOnce();
    expect(readdirSync(a)).toContain("new in A.txt");
    expect(listLedger({ limit: 1000 }).filter((e) => e.driveId === aId)).toHaveLength(2);
    expect(readdirSync(b)).toEqual([NEW_NAME]);

    // Approve and undo on A are refused and change nothing.
    const before = readdirSync(a).sort();
    const approve = await asAdmin(`/review/${held.id}/approve`, { method: "POST", body: "{}" });
    expect(approve.status).toBe(409);
    expect(await approve.text()).toContain("TIDY_LOCAL_ROOTS");
    expect((await asAdmin(`/activity/${applied.id}/undo`, { method: "POST" })).status).toBe(409);
    expect(readdirSync(a).sort()).toEqual(before);
  });
});

describe("settings changed while a file is being classified", () => {
  test("switching to dry-run mid-run stops the rename", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "draft.txt"), PR);
    answers["draft.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95, whileThinking: () => setDryRun(libId, true) };
    await pollOnce();
    expect(files()).toEqual(["draft.txt"]);
    expect(ledger()[0]).toMatchObject({ status: "needs_review" });
    expect(ledger()[0].error).toContain("dry-run");
  });

  test("a rulebook edit mid-run sends the file to review", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "draft.txt"), PR);
    answers["draft.txt"] = {
      descriptor: "Phase2-Topline", confidence: 0.95,
      whileThinking: () => putRulebook(libId, { ...rulebook, confidenceThreshold: 0.99 }),
    };
    await pollOnce();
    expect(files()).toEqual(["draft.txt"]);
    expect(ledger()[0].error).toContain("rulebook changed");
  });
});

describe("nothing is left stranded", () => {
  test("a failed model call shows in review, where a person can name the file", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "no answer.txt"), PR); // the stub throws for a file it has no answer for
    await pollOnce();
    expect(files()).toEqual(["no answer.txt"]);
    const [entry] = ledger();
    expect(entry.status).toBe("failed");
    const queue = (await (await asAdmin("/review")).json()) as { id: number }[];
    expect(queue.map((e) => e.id)).toContain(entry.id);
    const res = await asAdmin(`/review/${entry.id}/approve`, { method: "POST", body: JSON.stringify({ name: "named by hand.txt" }) });
    expect(res.status).toBe(200);
    expect(files()).toEqual(["named by hand.txt"]);
  });

  test("entries cut off by a restart are moved to review at startup", async () => {
    await newLibrary(true);
    const seen = insertLedgerEntry({ driveId: libId, itemId: "1", cTag: "sha256:a", eTag: null, status: "seen", originalName: "a.txt" });
    const mid = insertLedgerEntry({ driveId: libId, itemId: "2", cTag: "sha256:b", eTag: null, status: "seen", originalName: "b.txt" });
    updateLedgerEntry(mid, { status: "in_progress" });
    const done = insertLedgerEntry({ driveId: libId, itemId: "3", cTag: "sha256:c", eTag: null, status: "seen", originalName: "c.txt" });
    updateLedgerEntry(done, { status: "applied" });

    expect(recoverInterruptedEntries()).toBeGreaterThanOrEqual(2);
    expect(getLedgerEntry(seen)?.status).toBe("needs_review");
    expect(getLedgerEntry(mid)?.status).toBe("needs_review");
    expect(getLedgerEntry(mid)?.error).toContain("interrupted");
    expect(getLedgerEntry(done)?.status).toBe("applied");
  });
});

describe("startup without the handle-based walk (macOS, Windows)", () => {
  test("an ordinary configured folder stops startup before it is read or registered", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tidy-ordinary-"));
    writeFileSync(join(dir, "draft.txt"), PR);
    const before = listLibraries().length;
    await expect(registerLocalLibraries([dir], { byHandle: false })).rejects.toBeInstanceOf(LocalFolderUnsupportedError);
    expect(listLibraries().length).toBe(before);
    expect(readdirSync(dir)).toEqual(["draft.txt"]);
  });

  test("Tidy's own private working folder is still registered", async () => {
    const dir = makePrivateWorkdir("tidy-private-");
    const [lib] = await registerLocalLibraries([dir], { byHandle: false });
    expect(lib.source).toBe("local");
  });
});

// ---------- failure and recovery ----------
// What happens when a step outside Tidy fails, or Tidy itself stops, and how
// each case gets back to a known state. docs/OPERATIONS.md describes the same.

/** A local source whose writes fail on demand, as a revoked permission or an outage would. */
function failing(opts: { rename?: Error; metadata?: Error; list?: Error }) {
  wrapSourcesForTests((s, lib) => (lib.id !== libId ? s : {
    ...s,
    listChanges: opts.list ? async () => { throw opts.list; } : s.listChanges,
    rename: opts.rename ? async () => { throw opts.rename; } : s.rename,
    writeMetadata: opts.metadata ? async () => { throw opts.metadata; } : s.writeMetadata,
  }));
}

describe("model provider outage, and recovery", () => {
  test("every file during the outage waits in review untouched, and a retry after it renames them", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "one.txt"), `${PR} one`);
    writeFileSync(join(root, "two.txt"), `${PR} two`);
    await pollOnce(); // no stub answers yet: every model call throws, as in an outage
    expect(files()).toEqual(["one.txt", "two.txt"]);
    expect(ledger().map((e) => e.status)).toEqual(["failed", "failed"]);

    // The provider is back. Nothing changed in the files, so no sweep brings them back on its own...
    answers["one.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    answers["two.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    await pollOnce();
    expect(ledger().map((e) => e.status)).toEqual(["failed", "failed"]);

    // ...a person retries them from Review.
    for (const e of ledger()) expect((await asAdmin(`/review/${e.id}/retry`, { method: "POST" })).status).toBe(200);
    expect(ledger().map((e) => e.status)).toEqual(["applied", "applied"]);
    expect(files()).toEqual([
      "2026-01-14_Halvenor_PressRelease_Phase2-Topline_v1 (2).txt",
      "2026-01-14_Halvenor_PressRelease_Phase2-Topline_v1.txt",
    ]);
  });

  test("retry is refused for a file a check held: asking again is not a way past a check", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "vague.txt"), PR);
    answers["vague.txt"] = { descriptor: "Phase2-Topline", confidence: 0.4 };
    await pollOnce();
    const [held] = ledger();
    expect(held.status).toBe("needs_review");
    expect((await asAdmin(`/review/${held.id}/retry`, { method: "POST" })).status).toBe(409);
  });

  test("a retry of a file edited since it failed drops the old entry; the new version is processed on its own", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "draft.txt"), PR);
    await pollOnce();
    const [failed] = ledger();
    writeFileSync(join(root, "draft.txt"), `${PR} edited`);
    expect((await asAdmin(`/review/${failed.id}/retry`, { method: "POST" })).status).toBe(409);
    expect(getLedgerEntry(failed.id)?.status).toBe("dropped");
    answers["draft.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    await pollOnce();
    expect(files()).toEqual([NEW_NAME]);
  });
});

describe("Tidy stopped mid-run, and recovery", () => {
  test("stopped after the rename but before the ledger said so: the next start puts it in review, approving keeps the name, nothing is renamed twice", async () => {
    await newLibrary(false);
    writeFileSync(join(root, "draft.txt"), PR);
    answers["draft.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    await pollOnce(); // dry-run: a proposal, no rename
    const [entry] = ledger();
    expect(entry.proposedName).toBe(NEW_NAME);

    // The crash: the file already carries the new name, the ledger still says in_progress.
    renameSync(join(root, "draft.txt"), join(root, NEW_NAME));
    updateLedgerEntry(entry.id, { status: "in_progress" });
    setDryRun(libId, false);

    recoverInterruptedEntries(); // what startup does
    expect(getLedgerEntry(entry.id)).toMatchObject({ status: "needs_review", error: expect.stringContaining("interrupted") });
    await pollOnce(); // the renamed file has the same content: the gate recognises it
    expect(ledger()).toHaveLength(1);

    const res = await asAdmin(`/review/${entry.id}/approve`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(files()).toEqual([NEW_NAME]); // no "(2)": the name it already had is kept
    expect(getLedgerEntry(entry.id)).toMatchObject({ status: "applied", finalName: NEW_NAME });
  });

  test("stopped before the rename: the interrupted file can be retried and is renamed normally", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "draft.txt"), PR);
    answers["draft.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95, whileThinking: () => { throw new Error("process killed"); } };
    await pollOnce();
    const [entry] = ledger();
    updateLedgerEntry(entry.id, { status: "in_progress" }); // as a crash would leave it
    recoverInterruptedEntries();
    delete answers["draft.txt"].whileThinking;
    expect((await asAdmin(`/review/${entry.id}/retry`, { method: "POST" })).status).toBe(200);
    expect(files()).toEqual([NEW_NAME]);
  });
});

describe("a file edited while it is being processed", () => {
  test("the stale run renames nothing, and the edited version goes through on the next sweep", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "draft.txt"), PR);
    answers["draft.txt"] = {
      descriptor: "Phase2-Topline", confidence: 0.95,
      whileThinking: () => writeFileSync(join(root, "draft.txt"), `${PR} with a late edit`),
    };
    await pollOnce();
    expect(files()).toEqual(["draft.txt"]);
    expect(ledger()[0]).toMatchObject({ status: "dropped", error: "content changed mid-pipeline" });

    delete answers["draft.txt"].whileThinking;
    await pollOnce();
    expect(files()).toEqual([NEW_NAME]);
    expect(ledger().map((e) => e.status).sort()).toEqual(["applied", "dropped"]);
  });
});

describe("writes refused or failing at the source", () => {
  test("a refused rename (permission revoked) holds the file in review, renames nothing, and the next library still runs", async () => {
    await newLibrary(true);
    const first = { id: libId, root };
    writeFileSync(join(root, "draft.txt"), PR);
    answers["draft.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    failing({ rename: new Error("Graph 403 accessDenied") });

    await newLibrary(true); // a second, healthy library
    writeFileSync(join(root, "other.txt"), PR);
    answers["other.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };

    libId = first.id; // the wrapper targets the first library
    await pollOnce();
    const firstEntry = listLedger({ limit: 1000 }).find((e) => e.driveId === first.id);
    expect(firstEntry).toMatchObject({ status: "needs_review", error: expect.stringContaining("apply failed") });
    expect(readdirSync(first.root)).toEqual(["draft.txt"]);
    expect(listLedger({ limit: 1000 }).find((e) => e.originalName === "other.txt")?.status).toBe("applied");
  });

  test("a library whose listing fails (credentials revoked) is skipped, and the others still run", async () => {
    await newLibrary(true);
    const broken = libId;
    failing({ list: new Error("Graph 401 InvalidAuthenticationToken") });
    await newLibrary(true);
    writeFileSync(join(root, "fine.txt"), PR);
    answers["fine.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    const events: string[] = [];
    const stop = addLogSink((e) => { if (e.library === broken) events.push(e.event); });
    try {
      libId = broken;
      await pollOnce();
    } finally {
      stop();
    }
    expect(events).toContain("library.sweep_failed");
    expect(listLedger({ limit: 1000 }).find((e) => e.originalName === "fine.txt")?.status).toBe("applied");
  });

  test("renamed, then the metadata write failed: the entry says applied with the new name and the error, and undo still works", async () => {
    await newLibrary(true);
    writeFileSync(join(root, "draft.txt"), PR);
    answers["draft.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    failing({ metadata: new Error("Graph 503 serviceUnavailable") });
    await pollOnce();
    expect(files()).toEqual([NEW_NAME]);
    const [entry] = ledger();
    expect(entry).toMatchObject({ status: "applied", finalName: NEW_NAME });
    expect(entry.error).toContain("writing the metadata columns failed");

    expect((await asAdmin(`/activity/${entry.id}/undo`, { method: "POST" })).status).toBe(200);
    expect(files()).toEqual(["draft.txt"]);
  });

  test("approving from review when the metadata write fails still records the rename", async () => {
    await newLibrary(false);
    writeFileSync(join(root, "draft.txt"), PR);
    answers["draft.txt"] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    await pollOnce();
    failing({ metadata: new Error("Graph 503 serviceUnavailable") });
    const [entry] = ledger();
    expect((await asAdmin(`/review/${entry.id}/approve`, { method: "POST" })).status).toBe(200);
    expect(files()).toEqual([NEW_NAME]);
    expect(getLedgerEntry(entry.id)).toMatchObject({ status: "applied", finalName: NEW_NAME, actor: TEST_ADMIN });
    expect(getLedgerEntry(entry.id)?.error).toContain("metadata");
  });
});

describe("operational logs", () => {
  test("say what happened to which entry, without file names or document text", async () => {
    await newLibrary(true);
    const secretName = "Jordan Example - settlement draft.txt";
    writeFileSync(join(root, secretName), `${PR} Private detail: account 0042.`);
    writeFileSync(join(root, "no answer here.txt"), PR); // a failed model call is logged too
    answers[secretName] = { descriptor: "Phase2-Topline", confidence: 0.95 };
    const lines: string[] = [];
    const stop = addLogSink((e) => lines.push(JSON.stringify(e)), { replaceConsole: true });
    try {
      await pollOnce();
    } finally {
      stop();
    }
    const all = lines.join("\n");
    expect(all).toContain('"event":"pipeline.finished"');
    expect(all).toContain('"outcome":"applied"');
    expect(all).toContain('"outcome":"failed"');
    for (const leak of ["Jordan", "settlement", "no answer here", "account 0042", "Halvenor", NEW_NAME]) expect(all).not.toContain(leak);
  });
});
