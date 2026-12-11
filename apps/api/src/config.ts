import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAdminTokens } from "./admin-tokens";

// Bun only auto-loads .env from the working directory, but the documented home
// for .env is the repo root and our scripts run from apps/api. Load the root
// file explicitly. Values already present in the environment always win, so a
// real deployment (container env vars) or an apps/api/.env override this.
const rootEnv = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".env");
if (existsSync(rootEnv)) {
  for (const line of readFileSync(rootEnv, "utf8").split("\n")) {
    if (line.trimStart().startsWith("#")) continue;
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    const [, key, raw] = m;
    if (process.env[key] !== undefined) continue;
    process.env[key] = raw.replace(/^["']|["']$/g, "");
  }
}

/** A whole number above zero from the environment, or the default. Anything else stops startup. */
function positiveInt(name: string, fallback: number): number {
  const raw = Bun.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a whole number above 0, got "${raw}"`);
  return n;
}

export const config = {
  tenantId: Bun.env.TENANT_ID ?? "",
  clientId: Bun.env.CLIENT_ID ?? "",
  clientSecret: Bun.env.CLIENT_SECRET ?? "",
  anthropicApiKey: Bun.env.ANTHROPIC_API_KEY ?? "",
  classifierModel: Bun.env.CLASSIFIER_MODEL ?? "claude-sonnet-5",
  /**
   * How scanned/image-only documents are read:
   *  - "claude": the document goes straight to the Claude classifier as vision
   *    input (no separate transcription step; default)
   *  - "mistral": a dedicated Mistral OCR pass transcribes to markdown first,
   *    then the text classifier runs (cheaper at high volume; needs MISTRAL_API_KEY)
   */
  ocrProvider: (Bun.env.OCR_PROVIDER ?? "claude") as "claude" | "mistral",
  mistralApiKey: Bun.env.MISTRAL_API_KEY ?? "",
  port: Number(Bun.env.PORT ?? 3001),
  /** Interface to listen on. Same machine only by default; a container sets 0.0.0.0. */
  host: Bun.env.HOST || "127.0.0.1",
  /** Named admin tokens ("name:token,..."). None means the admin API stays off. */
  adminTokens: parseAdminTokens(Bun.env.ADMIN_TOKENS ?? "", new Date()),
  pollIntervalSeconds: Number(Bun.env.POLL_INTERVAL_SECONDS ?? 60),
  /**
   * Public HTTPS base URL of this API (dev tunnel locally, real host in prod).
   * When set, Graph webhooks are subscribed and polling demotes to backup.
   * When empty, detection is polling-only.
   */
  publicBaseUrl: (Bun.env.PUBLIC_BASE_URL ?? "").replace(/\/$/, ""),
  /** Shared secret echoed back in every notification so we can reject forgeries. Webhooks stay off without it. */
  webhookClientState: Bun.env.WEBHOOK_CLIENT_STATE ?? "",
  /**
   * Local folders to watch, separated like PATH (":" on macOS/Linux). Set only
   * here, never from the admin UI: a UI field that points the server at any
   * folder would let whoever reaches the UI rename files anywhere on the host.
   */
  localRoots: (Bun.env.TIDY_LOCAL_ROOTS ?? "").split(delimiter).map((p) => p.trim()).filter(Boolean),
  /** Auto-applied renames allowed per library per hour; past it, files go to review. */
  autoApplyLimitPerHour: positiveInt("AUTO_APPLY_LIMIT_PER_HOUR", 30),
};

export function hasGraphCredentials(): boolean {
  return Boolean(config.tenantId && config.clientId && config.clientSecret);
}

/** Webhooks need both a public URL and the client state that proves a notification is genuine. */
export function webhooksEnabled(): boolean {
  return Boolean(config.publicBaseUrl && config.webhookClientState);
}

export function hasAnthropicKey(): boolean {
  return Boolean(config.anthropicApiKey);
}
