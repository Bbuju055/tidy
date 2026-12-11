import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "tidy-test-db-"));
// Never let a developer's real .env reach Graph or Anthropic from a test run.
process.env.TENANT_ID = "";
process.env.CLIENT_ID = "";
process.env.CLIENT_SECRET = "";
process.env.ANTHROPIC_API_KEY = "test-key-not-real";
process.env.TIDY_LOCAL_ROOTS = "";
// One admin for route tests; see test/admin.ts. Not a real credential.
// The end date is set a month out from today, so the test admin never expires mid-run.
const inAMonth = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
process.env.ADMIN_TOKENS = `tester:test-admin-token-not-a-real-secret-0000:${inAMonth}`;

// Keep test output readable: operational log lines go nowhere unless a test listens for them.
const { addLogSink } = await import("../src/log");
addLogSink(() => {}, { replaceConsole: true });
