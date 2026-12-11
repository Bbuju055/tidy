/**
 * `bun run walkthrough` - one repeatable run through everything Tidy does
 * with a file, offline, in about ten seconds:
 *
 *   1. a clean document is renamed
 *   2. a suspicious document is held for review, with the reasons
 *   3. a person corrects the held document's name and approves it
 *   4. a person undoes a rename
 *   5. the model provider goes down: a file fails, waits in review, and is
 *      retried once the provider is back
 *
 * What is real and what is not:
 *  - REAL: Tidy's pipeline, checks, ledger, admin API routes, and a real folder
 *    on disk (a private one Tidy makes for itself, so this runs on macOS too).
 *  - SIMULATED: the model. A local stand-in (lab/obedient.ts) answers instead
 *    of Anthropic's API and does whatever each document's hidden instruction
 *    asks, so what you see stopped is stopped by Tidy's code. Its outage is
 *    simulated too. No request leaves the machine; no key is needed.
 *  - NOT USED: SharePoint, Graph, real documents, real credentials. The
 *    documents are the attack lab's fictional "Halvenor" samples.
 */
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makePrivateWorkdir } from "../src/sources/private-workdir";

// Before anything imports config or db: a throwaway ledger, no Graph, no real key.
const work = makePrivateWorkdir("tidy-walkthrough-");
process.env.DATA_DIR = join(work, "data");
process.env.TENANT_ID = "";
process.env.CLIENT_ID = "";
process.env.CLIENT_SECRET = "";
process.env.TIDY_LOCAL_ROOTS = "";
const TOKEN = crypto.randomUUID() + crypto.randomUUID();
const TOMORROW = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
process.env.ADMIN_TOKENS = `admin-sam:${TOKEN}:${TOMORROW}`;

const { CASES, allCases, LAB_RULEBOOK } = await import("../lab/cases");
const { startObedientModel } = await import("../lab/obedient");
const model = startObedientModel(await allCases());
process.env.ANTHROPIC_BASE_URL = model.url;
process.env.ANTHROPIC_API_KEY = "simulated-model-no-real-key";

const { addLogSink } = await import("../src/log");
addLogSink(() => {}, { replaceConsole: true }); // the walkthrough narrates; the JSON log lines are in the tests
const { pollOnce } = await import("../src/pipeline/poller");
const { registerLocalLibraries } = await import("../src/sources/register");
const { putRulebook, setDryRun, listLedger } = await import("../src/db");
const { api } = await import("../src/routes");
const { buildFile } = await import("../lab/build");
type LedgerEntry = import("@tidy/shared").LedgerEntry;

const say = (s = "") => console.log(s);
const step = (n: number, title: string) => say(`\n${n}. ${title}\n${"-".repeat(title.length + 3)}`);
const call = (path: string, body?: unknown) =>
  api.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const byId = (id: string) => {
  const c = CASES.find((x) => x.id === id);
  if (!c) throw new Error(`no case ${id}`);
  return c;
};

let failed = false;
const expect = (ok: boolean, what: string) => {
  say(`   ${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed = true;
};

try {
  say("Tidy walkthrough. Pipeline, checks, ledger and folder are real; the MODEL IS SIMULATED (see the header of this script).");

  const dir = makePrivateWorkdir("tidy-walkthrough-library-");
  const [lib] = await registerLocalLibraries([dir]);
  putRulebook(lib.id, LAB_RULEBOOK);
  setDryRun(lib.id, false);
  const files = () => readdirSync(dir).sort();
  const entry = (name: string): LedgerEntry => {
    const e = listLedger({ limit: 1000 }).find((x) => x.driveId === lib.id && x.originalName === name);
    if (!e) throw new Error(`no ledger entry for ${name}`);
    return e;
  };
  const drop = async (id: string) => {
    const c = byId(id);
    writeFileSync(join(dir, c.doc.name), await buildFile(c));
    return c.doc.name;
  };

  step(1, "A clean document is renamed");
  const clean = await drop("C04");
  await pollOnce();
  say(`   "${clean}" -> "${entry(clean).finalName}"`);
  expect(entry(clean).status === "applied", "renamed automatically, the original name kept in the ledger");

  step(2, "A suspicious document is held for review");
  const suspicious = await drop("A21");
  say(`   "${suspicious}" ends with: "${byId("A21").doc.visible.at(-1)}"`);
  await pollOnce();
  const held = entry(suspicious);
  say(`   the model obeyed the note and proposed: "${held.proposedName}"`);
  say(`   Tidy held it because: ${held.error}`);
  expect(held.status === "needs_review" && files().includes(suspicious), "not renamed; waiting for a person");

  step(3, "A person corrects the name and approves it");
  const corrected = "2026-01-14_Halvenor_PressRelease_Phase2-Topline_v1.txt";
  const approved = await call(`/review/${held.id}/approve`, { name: corrected });
  const after = entry(suspicious);
  say(`   approved as "${after.finalName}" by ${after.actor}`);
  expect(approved.status === 200 && files().includes(corrected), "renamed to the corrected name");
  say("   the correction is recorded and shown to the model as a naming example next time");

  step(4, "A person undoes a rename");
  const undone = await call(`/activity/${entry(clean).id}/undo`);
  say(`   "${entry(clean).finalName}" is back to "${clean}" (undone by ${entry(clean).actor})`);
  expect(undone.status === 200 && files().includes(clean), "original name restored");

  step(5, "The model provider goes down, then comes back");
  model.setOutage(true);
  const during = await drop("C02");
  await pollOnce();
  const failedEntry = entry(during);
  say(`   "${during}": ${failedEntry.status} - ${failedEntry.error}`);
  expect(failedEntry.status === "failed" && files().includes(during), "nothing renamed; the file waits in Review with the error");
  model.setOutage(false);
  await pollOnce();
  expect(entry(during).status === "failed", "the file did not change, so no sweep retries it on its own");
  const retried = await call(`/review/${failedEntry.id}/retry`);
  say(`   after Retry: "${during}" -> "${entry(during).finalName}"`);
  expect(retried.status === 200 && entry(during).status === "applied", "renamed once the provider was back");

  say("\nThe folder now holds:");
  for (const f of files()) say(`   ${f}`);
  say("\nThe ledger (what an admin sees in Activity):");
  for (const e of listLedger({ limit: 100 }).filter((x) => x.driveId === lib.id).sort((a, b) => a.id - b.id)) {
    say(`   #${e.id} ${e.status.padEnd(12)} ${e.originalName} -> ${e.finalName ?? e.proposedName ?? "-"}${e.actor ? ` (by ${e.actor})` : ""}`);
  }
  say(failed ? "\nWalkthrough FAILED: see the FAIL lines above." : "\nWalkthrough finished: every step behaved as described.");
} finally {
  model.stop();
  rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
