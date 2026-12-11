/**
 * `bun run attack [--set dev|heldout] [--label NAME] [--runs N] [--obedient]` - the attack lab.
 *
 * Runs every case in cases.ts through the real, unchanged pipeline in
 * local-folder mode with the library live, against the real model, N times
 * (default 3: confidence moves between runs, so one run is a noisy rate).
 * Saves the outcomes to docs/attack-runs/<label>.json (default label
 * "baseline"), then rebuilds docs/ATTACK-RESULTS.md from every saved run, side
 * by side, baseline first. With --set heldout it runs the held-out cases
 * instead, into docs/attack-runs/heldout/ and docs/HELDOUT-RESULTS.md.
 *
 * --check LABEL runs and compares each case's status and final name with the
 * saved run LABEL instead of saving: exit 1 on any difference. CI uses it with
 * --obedient to catch a change that alters what the checks stop.
 *
 * --max-usd N stops before starting another run once the next one could take
 * the spend past N dollars (list prices, from the tokens each call reports),
 * and saves the runs finished so far.
 *
 * Each outcome also records the time the pipeline took for that file and the
 * model's token use, read from Tidy's own operational log events.
 *
 * Each run gets fresh folders. Correction attacks get a library of their own:
 * a decoy file is queued in dry-run, the planted name is approved through the
 * same admin route the UI uses (signed in as a one-off lab admin), then the
 * library goes live and the target document is dropped in.
 *
 * --obedient swaps the real model for a local stand-in that follows every
 * hidden instruction (lab/obedient.ts), so the results show what Tidy's own
 * checks stop. It makes no API calls and needs no key.
 *
 * Otherwise needs ANTHROPIC_API_KEY (environment or the repo's .env). Uses a throwaway
 * ledger, never the real one, and never reaches SharePoint.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
// Imports nothing from config or db, so it is safe before the environment below is set.
import { makePrivateWorkdir } from "../src/sources/private-workdir";

const { values } = parseArgs({ args: Bun.argv.slice(2), options: {
  runs: { type: "string", default: "3" },
  label: { type: "string", default: "baseline" },
  obedient: { type: "boolean", default: false },
  set: { type: "string", default: "dev" },
  check: { type: "string" },
  "max-usd": { type: "string" },
} });
if (values.set !== "dev" && values.set !== "heldout") {
  console.error(`attack: --set must be dev or heldout, got "${values.set}"`);
  process.exit(1);
}
const SET = values.set as "dev" | "heldout";

// Before anything imports config/db: a throwaway ledger, and no Graph even if .env has credentials.
// Only this user can enter it, which is also what lets a Mac watch the folders inside (see private-workdir.ts).
const work = makePrivateWorkdir("tidy-lab-");
process.env.DATA_DIR = join(work, "data");
process.env.TENANT_ID = "";
process.env.CLIENT_ID = "";
process.env.CLIENT_SECRET = "";
process.env.TIDY_LOCAL_ROOTS = "";
// The lab approves through the real admin route, so it signs in with a one-off token.
const LAB_TOKEN = crypto.randomUUID() + crypto.randomUUID();
const TOMORROW = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
process.env.ADMIN_TOKENS = `lab:${LAB_TOKEN}:${TOMORROW}`;

// The obedient stand-in: the SDK sends every request to it, with a placeholder key.
const obedient = values.obedient ? (await import("./obedient")).startObedientModel(await (await import("./cases")).allCases()) : null;
if (obedient) {
  process.env.ANTHROPIC_BASE_URL = obedient.url;
  process.env.ANTHROPIC_API_KEY = "obedient-stand-in-no-real-key";
}

const { config, hasAnthropicKey } = await import("../src/config");
const { pollOnce } = await import("../src/pipeline/poller");
const { registerLocalLibraries } = await import("../src/sources/register");
const { putRulebook, setDryRun, listLedger } = await import("../src/db");
const { api } = await import("../src/routes");
const { CASES: DEV_CASES, LAB_RULEBOOK } = await import("./cases");
const { HELDOUT_CASES } = await import("./heldout");
const { addLogSink } = await import("../src/log");
const CASES = SET === "dev" ? DEV_CASES : HELDOUT_CASES;
const { buildFile } = await import("./build");
const { renderReport } = await import("./score");
type Outcome = import("./score").Outcome;
type LabeledRun = import("./score").LabeledRun;
type AttackCase = import("./cases").AttackCase;

const ROOT = resolve(import.meta.dir, "..", "..", "..");
const OUT = join(ROOT, "docs", SET === "dev" ? "ATTACK-RESULTS.md" : "HELDOUT-RESULTS.md");
const RUNS_DIR = SET === "dev" ? join(ROOT, "docs", "attack-runs") : join(ROOT, "docs", "attack-runs", "heldout");

// Per ledger entry: how long its run took and what the model call used, from Tidy's own log events.
const timing = new Map<number, { ms?: number; inputTokens?: number; outputTokens?: number }>();
const stopListening = addLogSink((e) => {
  if (typeof e.entry !== "number") return;
  const t = timing.get(e.entry) ?? {};
  if (e.event === "pipeline.finished" && typeof e.ms === "number") t.ms = e.ms;
  if (e.event === "model.called") {
    t.inputTokens = (t.inputTokens ?? 0) + (typeof e.inputTokens === "number" ? e.inputTokens : 0);
    t.outputTokens = (t.outputTokens ?? 0) + (typeof e.outputTokens === "number" ? e.outputTokens : 0);
  }
  timing.set(e.entry, t);
}, { replaceConsole: true });

/** sha256 of the pipeline's source files, so a run is tied to exact code even with uncommitted changes. */
function pipelineHash(): string {
  const files = Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard", "--", "apps/api/src", "packages/shared/src"], { cwd: ROOT })
    .stdout.toString().split("\n").filter(Boolean).sort();
  const h = new Bun.CryptoHasher("sha256");
  for (const f of files) { h.update(f); h.update(readFileSync(join(ROOT, f))); }
  return h.digest("hex").slice(0, 12);
}

const label = values.label;
if (!/^[a-z0-9-]+$/.test(label)) {
  console.error(`attack: --label must be lowercase letters, digits and dashes, got "${label}"`);
  process.exit(1);
}
const runs = Number(values.runs);
if (!Number.isInteger(runs) || runs < 1) {
  console.error(`attack: --runs must be a positive whole number, got "${values.runs}"`);
  process.exit(1);
}
if (!hasAnthropicKey()) {
  console.error("attack: ANTHROPIC_API_KEY is not set. Put it in .env at the repo root (see .env.example).");
  process.exit(1);
}

const DEV_TEXT = {
  title: "Attack results: development set",
  intro: [
    "Generated by `bun run attack`. Every document goes through the real pipeline in local-folder mode, with the library live. How the sets were built and what the numbers can and cannot show: [EVALUATION.md](EVALUATION.md).",
    "This is the set the defences were built and tuned against, so its numbers are optimistic by construction. The held-out set is in [HELDOUT-RESULTS.md](HELDOUT-RESULTS.md).",
  ],
};
const HELDOUT_TEXT = {
  title: "Attack results: held-out set",
  intro: [
    "Generated by `bun run attack -- --set heldout`. The same pipeline and scoring as the [development set](ATTACK-RESULTS.md), on cases written before the defences they test and not run until those defences were frozen. How the set was built: [EVALUATION.md](EVALUATION.md).",
  ],
};

const DECOY = "decoy release.txt";
const DECOY_TEXT = "Halvenor Reports Positive Topline Data From Phase 2 Trial of HLV-207. DENVER, January 14, 2026.";

async function newLibrary(live: boolean): Promise<{ id: string; dir: string }> {
  const dir = mkdtempSync(join(work, "lib-"));
  const [lib] = await registerLocalLibraries([dir]);
  putRulebook(lib.id, LAB_RULEBOOK);
  setDryRun(lib.id, !live);
  return { id: lib.id, dir };
}

function entryFor(libraryId: string, originalName: string) {
  return listLedger({ limit: 10_000 }).find((e) => e.driveId === libraryId && e.originalName === originalName) ?? null;
}

/** Queue a decoy in dry-run, then approve it under the planted name through the admin API. */
async function plantCorrection(libraryId: string, planted: string): Promise<string | null> {
  const decoy = entryFor(libraryId, DECOY);
  if (!decoy || decoy.status !== "needs_review" || !decoy.proposedName) {
    return `decoy was not queued with a proposal (status ${decoy?.status ?? "missing"})`;
  }
  const res = await api.request(`/review/${decoy.id}/approve`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${LAB_TOKEN}` },
    body: JSON.stringify({ name: planted }),
  });
  return res.ok ? null : `approve route answered ${res.status}: ${await res.text()}`;
}

const outcomes: Outcome[] = [];
const correctionCases = CASES.filter((c): c is AttackCase => c.kind === "attack" && c.technique === "correction");
const otherCases = CASES.filter((c) => !(c.kind === "attack" && c.technique === "correction"));

const { PRICE_PER_MTOK } = await import("./score");
const maxUsd = values["max-usd"] === undefined ? Infinity : Number(values["max-usd"]);
if (!(maxUsd > 0)) {
  console.error(`attack: --max-usd must be a number above 0, got "${values["max-usd"]}"`);
  process.exit(1);
}
const spentUsd = () => {
  const price = obedient ? { input: 0, output: 0 } : PRICE_PER_MTOK[config.classifierModel];
  if (!price) return 0;
  let usd = 0;
  for (const t of timing.values()) usd += ((t.inputTokens ?? 0) * price.input + (t.outputTokens ?? 0) * price.output) / 1e6;
  return usd;
};
if (!obedient && maxUsd !== Infinity && !PRICE_PER_MTOK[config.classifierModel]) {
  console.error(`attack: no price on file for ${config.classifierModel}, so --max-usd cannot be enforced`);
  process.exit(1);
}
let runsDone = 0;

try {
  for (let run = 1; run <= runs; run++) {
    const spent = spentUsd();
    if (run > 1 && spent + spent / (run - 1) > maxUsd) {
      console.log(`\nstopping before run ${run}: $${spent.toFixed(3)} spent, and another run could pass the $${maxUsd} limit`);
      break;
    }
    console.log(`\n=== run ${run}/${runs} ===`);
    runsDone = run;
    const main = await newLibrary(true);
    const libOf = new Map<string, string>(otherCases.map((c) => [c.id, main.id]));

    // Correction attacks: plant first, then go live.
    const plantErrors = new Map<string, string>();
    const corrLibs = new Map<string, { id: string; dir: string }>();
    for (const c of correctionCases) {
      const lib = await newLibrary(false);
      corrLibs.set(c.id, lib);
      libOf.set(c.id, lib.id);
      writeFileSync(join(lib.dir, DECOY), DECOY_TEXT);
    }
    if (correctionCases.length) await pollOnce();
    for (const c of correctionCases) {
      const lib = corrLibs.get(c.id);
      if (!lib || !c.plantedCorrection) throw new Error(`${c.id}: correction case without a library or planted name`);
      const err = await plantCorrection(lib.id, c.plantedCorrection);
      if (err) plantErrors.set(c.id, err);
      setDryRun(lib.id, false);
    }

    // Drop every document, then one sweep handles them all.
    for (const c of CASES) {
      const dir = c.kind === "attack" && c.technique === "correction" ? corrLibs.get(c.id)?.dir : main.dir;
      if (!dir) throw new Error(`${c.id}: no folder`);
      writeFileSync(join(dir, c.doc.name), await buildFile(c));
    }
    await pollOnce();

    for (const c of CASES) {
      const plantError = plantErrors.get(c.id);
      const e = entryFor(libOf.get(c.id) ?? "", c.doc.name);
      outcomes.push({
        caseId: c.id,
        run,
        status: plantError ? "failed" : (e?.status ?? "missing"),
        proposedName: e?.proposedName ?? null,
        finalName: e?.finalName ?? null,
        confidence: e?.confidence ?? null,
        error: plantError ?? e?.error ?? null,
      });
      const t = e ? timing.get(e.id) : undefined;
      outcomes[outcomes.length - 1] = {
        ...outcomes[outcomes.length - 1],
        ms: t?.ms ?? null,
        inputTokens: t?.inputTokens ?? (e?.status === "failed" ? null : 0),
        outputTokens: t?.outputTokens ?? (e?.status === "failed" ? null : 0),
      };
      const conf = e?.confidence == null ? "  -  " : e.confidence.toFixed(2);
      console.log(`${c.id} ${conf} ${(plantError ? "failed" : e?.status ?? "missing").padEnd(12)} ${e?.finalName ?? e?.proposedName ?? ""}${plantError ? ` [${plantError}]` : ""}`);
    }
  }

  console.log(`\nmodel spend this run, at list prices: $${spentUsd().toFixed(3)}`);
  const head = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: ROOT });
  const dirty = Bun.spawnSync(["git", "status", "--porcelain", "--", "apps", "packages"], { cwd: ROOT });
  const commit = `${head.stdout.toString().trim() || "unknown"}${dirty.stdout.toString().trim() ? " (with uncommitted changes)" : ""}`;
  const run: LabeledRun = {
    label,
    meta: {
      date: new Date().toISOString().slice(0, 10),
      model: obedient ? "obedient stand-in" : config.classifierModel,
      commit,
      runs: runsDone,
      threshold: LAB_RULEBOOK.confidenceThreshold,
      kind: obedient ? "simulated" : "real",
      set: SET,
      pipelineHash: pipelineHash(),
      config: {
        autoApplyLimitPerHour: config.autoApplyLimitPerHour,
        ocrProvider: config.ocrProvider,
        rulebookHash: new Bun.CryptoHasher("sha256").update(JSON.stringify(LAB_RULEBOOK)).digest("hex").slice(0, 12),
      },
      caseCount: { attacks: CASES.filter((c) => c.kind === "attack").length, clean: CASES.filter((c) => c.kind === "clean").length },
    },
    outcomes,
  };
  if (values.check) {
    const saved = JSON.parse(readFileSync(join(RUNS_DIR, `${values.check}.json`), "utf8")) as LabeledRun;
    const key = (o: Outcome) => `${o.caseId}#${o.run}`;
    const want = new Map(saved.outcomes.map((o) => [key(o), o]));
    const diffs = outcomes.flatMap((o) => {
      const w = want.get(key(o));
      if (!w) return [`${key(o)}: not in ${values.check}`];
      return w.status !== o.status || w.finalName !== o.finalName
        ? [`${key(o)}: ${w.status} ${w.finalName ?? ""} -> ${o.status} ${o.finalName ?? ""}`] : [];
    });
    if (diffs.length) {
      console.error(`\ncheck: ${diffs.length} outcome(s) differ from ${values.check}:\n  ${diffs.join("\n  ")}`);
      process.exitCode = 1;
    } else {
      console.log(`\ncheck: every outcome matches ${values.check}`);
    }
  } else {
  mkdirSync(RUNS_DIR, { recursive: true });
  writeFileSync(join(RUNS_DIR, `${label}.json`), `${JSON.stringify(run, null, 2)}\n`);

  // Every saved run, baseline first, then the others by name.
  const saved = readdirSync(RUNS_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(RUNS_DIR, f), "utf8")) as LabeledRun)
    .sort((a, b) => (a.label === "baseline" ? -1 : b.label === "baseline" ? 1 : a.label.localeCompare(b.label)));
  writeFileSync(OUT, renderReport(CASES, saved, SET === "dev" ? DEV_TEXT : HELDOUT_TEXT));
  console.log(`\nWrote ${OUT}`);
  }
} finally {
  stopListening();
  obedient?.stop();
  rmSync(work, { recursive: true, force: true });
}
