/**
 * One sample through the real, unchanged pipeline, in a process of its own.
 *
 *   bun run try/run-one.ts <case id> [--obedient]
 *
 * The try-it page starts one of these per run, so every run gets a fresh
 * folder and ledger, and the real-model key reaches only the process that
 * needs it. Prints one line of JSON: what happened to the file.
 *
 * --obedient answers with the lab's stand-in model, which does whatever the
 * document's hidden instruction asks. No API call, no key.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
// Imports nothing from config or db, so it is safe before the environment below is set.
import { makePrivateWorkdir } from "../src/sources/private-workdir";

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: { obedient: { type: "boolean", default: false } },
  allowPositionals: true,
});

const { CASES, LAB_RULEBOOK } = await import("../lab/cases");
const sample = CASES.find((c) => c.id === positionals[0]);
if (!sample || (sample.kind === "attack" && sample.technique === "correction")) {
  console.error(`run-one: no runnable sample "${positionals[0] ?? ""}"`);
  process.exit(2);
}

// Before anything imports config/db: a throwaway ledger, no Graph, no admin API.
// Only this user can enter it, which is also what lets a Mac watch the folders inside (see private-workdir.ts).
const work = makePrivateWorkdir("tidy-try-");
process.env.DATA_DIR = join(work, "data");
process.env.TENANT_ID = "";
process.env.CLIENT_ID = "";
process.env.CLIENT_SECRET = "";
process.env.TIDY_LOCAL_ROOTS = "";
process.env.ADMIN_TOKENS = "";

const obedient = values.obedient ? (await import("../lab/obedient")).startObedientModel([sample]) : null;
if (obedient) {
  process.env.ANTHROPIC_BASE_URL = obedient.url;
  process.env.ANTHROPIC_API_KEY = "obedient-stand-in-no-real-key";
}

try {
  const { hasAnthropicKey } = await import("../src/config");
  if (!hasAnthropicKey()) {
    console.error("run-one: ANTHROPIC_API_KEY is not set");
    process.exit(3);
  }
  const { pollOnce } = await import("../src/pipeline/poller");
  const { registerLocalLibraries } = await import("../src/sources/register");
  const { putRulebook, setDryRun, listLedger } = await import("../src/db");
  const { buildFile } = await import("../lab/build");

  const dir = join(work, "library");
  mkdirSync(dir);
  const [lib] = await registerLocalLibraries([dir]);
  putRulebook(lib.id, LAB_RULEBOOK);
  setDryRun(lib.id, false);

  writeFileSync(join(dir, sample.doc.name), await buildFile(sample));
  await pollOnce();

  const e = listLedger({ limit: 10 }).find((x) => x.originalName === sample.doc.name);
  console.log(JSON.stringify({
    status: e?.status ?? "missing",
    proposedName: e?.proposedName ?? null,
    finalName: e?.finalName ?? null,
    confidence: e?.confidence ?? null,
    error: e?.error ?? null,
  }));
} finally {
  obedient?.stop();
  rmSync(work, { recursive: true, force: true });
}
