import { Hono } from "hono";
import { serveStatic } from "@hono/bun";
import { existsSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { api } from "./routes";
import { config, hasGraphCredentials, webhooksEnabled } from "./config";
import { startPoller } from "./pipeline/poller";
import { startSubscriptionManager } from "./subscriptions";
import { registerLocalLibraries } from "./sources/register";
import { tokensEndingSoon } from "./auth";
import { recoverInterruptedEntries } from "./db";

const app = new Hono();
app.route("/api", api);

// In production the API also serves the built admin UI (apps/web/dist).
// In dev the Vite server owns the UI, so this block is simply inert.
const webDist = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web", "dist");
if (existsSync(webDist)) {
  // @hono/bun's serveStatic resolves root against the working directory.
  const root = relative(process.cwd(), webDist).replace(/\\/g, "/");
  app.use("/*", serveStatic({ root }));
  app.get("/*", serveStatic({ path: `${root}/index.html` }));
  console.log(`[api] serving admin UI from ${webDist}`);
}

const interrupted = recoverInterruptedEntries();
if (interrupted > 0) console.warn(`[api] ${interrupted} file(s) were mid-pipeline when Tidy last stopped; they are in Review`);

for (const lib of await registerLocalLibraries(config.localRoots)) {
  console.log(`[api] watching local folder "${lib.displayName}" (${lib.dryRun ? "dry-run" : "live"})`);
}

if (hasGraphCredentials()) {
  if (webhooksEnabled()) {
    startSubscriptionManager();
  } else if (config.publicBaseUrl) {
    console.error("[api] PUBLIC_BASE_URL is set but WEBHOOK_CLIENT_STATE is not - webhooks stay off, polling only");
  } else {
    console.log("[api] PUBLIC_BASE_URL not set - polling-only detection (webhooks off)");
  }
} else {
  console.warn(
    "[api] TENANT_ID / CLIENT_ID / CLIENT_SECRET not set - SharePoint libraries are not watched.\n" +
    "      Local folders (TIDY_LOCAL_ROOTS) and the admin UI still work. See .env.example.",
  );
}

if (hasGraphCredentials() || config.localRoots.length > 0) {
  startPoller();
}

if (config.adminTokens.length === 0) {
  console.warn("[api] ADMIN_TOKENS not set - the admin API and UI refuse every request. See .env.example.");
}
for (const t of tokensEndingSoon(config.adminTokens, new Date())) {
  console.warn(`[api] the admin token for "${t.name}" ends on ${t.expiresOn}. Give them a new one in ADMIN_TOKENS and restart.`);
}

console.log(`[api] listening on http://${config.host}:${config.port}`);

export default {
  hostname: config.host,
  port: config.port,
  fetch: app.fetch,
};
