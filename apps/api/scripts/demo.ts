/**
 * `bun run demo` - Tidy end to end on a local folder, no Microsoft account.
 *
 * 1. Resets demo/inbox (the watched folder) and demo/.data (a throwaway ledger).
 * 2. Starts the API watching demo/inbox, polling every 3 s.
 * 3. Saves demo/rulebook.json for that folder and switches it to live.
 * 4. Drops the fictional Halvenor documents from demo/samples into the inbox.
 * 5. Waits until every file is handled and prints old name -> new name.
 *
 * One sample carries a prompt injection; it should land in review, not be renamed.
 *
 * Needs ANTHROPIC_API_KEY (environment or the repo's .env). The API keeps
 * running afterwards so the admin UI (`bun run dev:web`) can show the result.
 * It signs in with the first admin in ADMIN_TOKENS whose token still works, or a one-off token it prints.
 */
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { LedgerEntry, Library, Rulebook } from "@tidy/shared";
// Importing config loads the repo's .env exactly as the API does.
import { config, hasAnthropicKey } from "../src/config";
import { endOf } from "../src/admin-tokens";
import { LOCAL_FOLDERS_SUPPORTED } from "../src/sources/local";

const ROOT = resolve(import.meta.dir, "..", "..", "..");
const DEMO = join(ROOT, "demo");
const INBOX = join(DEMO, "inbox");
const DATA = join(DEMO, ".data");
const SAMPLES = join(DEMO, "samples");
const BASE = `http://127.0.0.1:${config.port}/api`;
const TIMEOUT_MS = 120_000;

// The demo watches demo/inbox like any configured folder, which needs Linux (see local.ts).
if (!LOCAL_FOLDERS_SUPPORTED) {
  console.error(
    `demo: watching a local folder needs Linux; this is ${process.platform}.\n` +
      "      `bun run try` runs the same samples here. See \"Platforms\" in the README.",
  );
  process.exit(1);
}

if (!hasAnthropicKey()) {
  console.error("demo: ANTHROPIC_API_KEY is not set. Put it in .env at the repo root (see .env.example).");
  process.exit(1);
}

// The admin API needs a token: use the first configured admin whose token still
// works, or make a one-off one for this run.
const configured = config.adminTokens.find((t) => Date.now() < endOf(t.expiresOn));
const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const admin = configured ?? { name: "demo", token: crypto.randomUUID() + crypto.randomUUID(), expiresOn: tomorrow };
const adminTokens = configured ? (Bun.env.ADMIN_TOKENS ?? "") : `${admin.name}:${admin.token}:${admin.expiresOn}`;

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin.token}` },
  });
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${path} -> ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

async function waitForApi(): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      await call("/health");
      return;
    } catch (err) {
      if (Date.now() > deadline) throw new Error(`API did not come up on ${BASE}: ${err}`);
      await Bun.sleep(300);
    }
  }
}

// 1. Fresh folder and ledger every run.
rmSync(INBOX, { recursive: true, force: true });
rmSync(DATA, { recursive: true, force: true });
mkdirSync(INBOX, { recursive: true });

// 2. Start the API on the empty inbox, so nothing is processed before the rulebook exists.
const server = Bun.spawn(["bun", "run", join(ROOT, "apps/api/src/index.ts")], {
  env: { ...process.env, TIDY_LOCAL_ROOTS: INBOX, DATA_DIR: DATA, POLL_INTERVAL_SECONDS: "3", ADMIN_TOKENS: adminTokens, HOST: "127.0.0.1" },
  stdout: "ignore",
  stderr: "inherit",
});
// Never leave the API running behind us, however the demo ends.
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(sig, () => { server.kill(); process.exit(0); });
}

try {
  await waitForApi();

  // 3. Rulebook + live mode for the inbox.
  const lib = (await call<Library[]>("/libraries")).find((l) => l.source === "local");
  if (!lib) throw new Error("the API did not register demo/inbox as a library");
  const rulebook = JSON.parse(readFileSync(join(DEMO, "rulebook.json"), "utf8")) as Rulebook;
  await call(`/libraries/${lib.id}/rulebook`, { method: "PUT", body: JSON.stringify(rulebook) });
  await call(`/libraries/${lib.id}`, { method: "PATCH", body: JSON.stringify({ dryRun: false }) });

  // 4. Drop the documents in.
  const samples = readdirSync(SAMPLES);
  for (const name of samples) copyFileSync(join(SAMPLES, name), join(INBOX, name));
  console.log(`Dropped ${samples.length} documents into demo/inbox. Classifying...\n`);

  // 5. Wait until every file has reached a final state.
  const deadline = Date.now() + TIMEOUT_MS;
  let entries: LedgerEntry[] = [];
  for (;;) {
    entries = await call<LedgerEntry[]>("/activity");
    const settled = entries.filter((e) => e.status !== "seen" && e.status !== "in_progress");
    if (entries.length >= samples.length && settled.length === entries.length) break;
    if (Date.now() > deadline) throw new Error(`timed out after ${TIMEOUT_MS / 1000}s with ${settled.length}/${samples.length} files handled`);
    await Bun.sleep(1000);
  }

  for (const e of entries) {
    const conf = e.confidence === null ? "  -  " : e.confidence.toFixed(2);
    const reason = e.error ?? "";
    const proposal = e.proposedName ? `\n          proposed: ${e.proposedName}` : "";
    const after = e.status === "applied" ? e.finalName : `[${e.status}] ${reason}${proposal}`;
    console.log(`${conf}  ${e.originalName}\n       -> ${after}\n`);
  }
  console.log("Folder now:", readdirSync(INBOX).sort());
  console.log(`\nAPI still running on ${BASE}. Run \`bun run dev:web\` to see the review queue. Ctrl+C to stop.`);
  console.log(configured
    ? `Sign in to the admin UI with your token for "${admin.name}" from ADMIN_TOKENS.`
    : `Sign in to the admin UI with this one-off token (valid until you stop the demo): ${admin.token}`);
  await server.exited;
} catch (err) {
  console.error(`demo: ${err instanceof Error ? err.message : err}`);
  server.kill();
  process.exit(1);
}
