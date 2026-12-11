/**
 * A ledger created by an older version is upgraded in place on startup, and a
 * migration error other than "already there" is not swallowed.
 */
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dbModule = join(import.meta.dir, "..", "src", "db.ts");

/** Load db.ts in a fresh process against `dir`, the way the server does on startup. */
function startAgainst(dir: string) {
  return Bun.spawnSync(["bun", "-e", `await import(${JSON.stringify(dbModule)})`], {
    env: { ...process.env, DATA_DIR: dir },
    stderr: "pipe",
  });
}

const columns = (file: string, table: string) =>
  new Database(file).query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((c) => c.name);

test("an old ledger without the newer columns is upgraded", () => {
  const dir = mkdtempSync(join(tmpdir(), "tidy-migrate-"));
  const file = join(dir, "app.db");
  const old = new Database(file, { create: true });
  old.exec(`CREATE TABLE ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, drive_id TEXT NOT NULL, item_id TEXT NOT NULL,
    ctag TEXT NOT NULL, etag TEXT, status TEXT NOT NULL, original_name TEXT, proposed_name TEXT, final_name TEXT,
    confidence REAL, evidence_json TEXT, error TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (drive_id, item_id, ctag))`);
  old.close();

  expect(startAgainst(dir).exitCode).toBe(0);
  expect(columns(file, "ledger")).toEqual(expect.arrayContaining(["classification_json", "actor"]));
});

test("a migration that fails for another reason stops startup", () => {
  const dir = mkdtempSync(join(tmpdir(), "tidy-migrate-"));
  const file = join(dir, "app.db");
  // A view named ledger: CREATE TABLE IF NOT EXISTS skips it, and ALTER TABLE cannot alter a view.
  const odd = new Database(file, { create: true });
  odd.exec("CREATE VIEW ledger AS SELECT 1 AS id");
  odd.close();

  const run = startAgainst(dir);
  expect(run.exitCode).not.toBe(0);
});
