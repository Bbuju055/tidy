/**
 * `bun run try` - the try-it page: pick a fixed sample, clean or attacked,
 * and watch Tidy rename it or hold it for review. Runs the real pipeline, one
 * process per run (run-one.ts). Visitors cannot upload files.
 *
 * Two models:
 *  - real: the configured Claude model. Needs ANTHROPIC_API_KEY on the server;
 *    the key never reaches the page. Limited per visitor and per day; past the
 *    cap, the page shows the recorded result instead.
 *  - obedient: the lab's stand-in that does whatever the document says. No key,
 *    no cost; it shows what Tidy's own checks stop.
 *
 * Settings (environment):
 *   PORT                        default 3002
 *   HOST                        default 127.0.0.1 (a container sets 0.0.0.0)
 *   ANTHROPIC_API_KEY           optional; without it only obedient runs are live
 *   CLASSIFIER_MODEL            passed through to the pipeline
 *   TRY_REAL_PER_VISITOR_HOUR   default 5
 *   TRY_OBEDIENT_PER_VISITOR_HOUR default 30
 *   TRY_REAL_PER_DAY            default 30, site-wide
 *   TRY_MAX_CONCURRENT          default 2
 *   TRY_CLIENT_IP_HEADER        a header the host's proxy sets to the caller's
 *                               address (Railway: x-real-ip). Unset: the socket address.
 */
import { join } from "node:path";
import { Limits, type Mode } from "./limits";
import { SAMPLES, caseById, savedResult, verdictOf, type RunResult } from "./samples";
import { IMAGES_DIR } from "../lab/build";
import { refuseRun, withSecurityHeaders } from "./guard";

function setting(name: string, fallback: number): number {
  const raw = Bun.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a whole number above 0, got "${raw}"`);
  return n;
}

const PORT = setting("PORT", 3002);
const HOST = Bun.env.HOST || "127.0.0.1";
const IP_HEADER = (Bun.env.TRY_CLIENT_IP_HEADER ?? "").toLowerCase();
const RUN_TIMEOUT_MS = 90_000;
const RUN_ONE = join(import.meta.dir, "run-one.ts");

/** The page's own files, by exact path: nothing here is built from the request. */
const STATIC: Record<string, { file: string; type: string; cache: string }> = {
  "/": { file: "page.html", type: "text/html; charset=utf-8", cache: "no-cache" },
  "/page.css": { file: "page.css", type: "text/css; charset=utf-8", cache: "no-cache" },
  "/page.js": { file: "page.js", type: "text/javascript; charset=utf-8", cache: "no-cache" },
  "/fonts/darker-grotesque.woff2": { file: "fonts/darker-grotesque.woff2", type: "font/woff2", cache: "public, max-age=86400" },
  "/fonts/jetbrains-mono.woff2": { file: "fonts/jetbrains-mono.woff2", type: "font/woff2", cache: "public, max-age=86400" },
};

const realAvailable = Boolean(Bun.env.ANTHROPIC_API_KEY);
const model = Bun.env.CLASSIFIER_MODEL || "claude-sonnet-5";
const limits = new Limits({
  realPerVisitorPerHour: setting("TRY_REAL_PER_VISITOR_HOUR", 5),
  obedientPerVisitorPerHour: setting("TRY_OBEDIENT_PER_VISITOR_HOUR", 30),
  realPerDay: setting("TRY_REAL_PER_DAY", 30),
  maxConcurrent: setting("TRY_MAX_CONCURRENT", 2),
});
setInterval(() => limits.sweep(), 10 * 60 * 1000);

/** Run one sample in its own process. Only a real run gets the key. */
async function runSample(id: string, mode: Mode): Promise<RunResult> {
  const env: Record<string, string> = { PATH: Bun.env.PATH ?? "", HOME: Bun.env.HOME ?? "/tmp", CLASSIFIER_MODEL: model };
  if (mode === "real") env.ANTHROPIC_API_KEY = Bun.env.ANTHROPIC_API_KEY ?? "";
  const proc = Bun.spawn(["bun", "run", RUN_ONE, id, ...(mode === "obedient" ? ["--obedient"] : [])], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), RUN_TIMEOUT_MS);
  try {
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(`run exited ${code}: ${err.trim().split("\n").slice(-3).join(" ")}`);
    const last = out.trim().split("\n").at(-1) ?? "";
    return JSON.parse(last) as RunResult;
  } finally {
    clearTimeout(timer);
  }
}

function visitorOf(req: Request, server: Bun.Server<undefined>): string {
  if (IP_HEADER) {
    const v = req.headers.get(IP_HEADER)?.split(",")[0]?.trim();
    if (v) return v;
  }
  return server.requestIP(req)?.address ?? "unknown";
}

const NOTICE: Record<string, string> = {
  "no-key": "Live runs on the real model are off on this server. This is the result recorded in the attack lab.",
  "daily-cap": "Today's live runs on the real model are used up. This is the result recorded in the attack lab. The obedient model still runs live.",
  "visitor-limit": "You have used your live runs on the real model for this hour. This is the result recorded in the attack lab.",
  unavailable: "Claude couldn't be reached just now. This is the result recorded in the attack lab.",
};

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function handleRun(req: Request, server: Bun.Server<undefined>): Promise<Response> {
  const refused = refuseRun(req);
  if (refused) return json({ error: refused.error }, refused.status);
  let body: { id?: unknown; mode?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ error: "send JSON: {\"id\": \"C01\", \"mode\": \"real\"}" }, 400);
  }
  const c = typeof body.id === "string" ? caseById(body.id) : null;
  const mode = body.mode === "real" || body.mode === "obedient" ? body.mode : null;
  if (!c || !mode) return json({ error: "unknown sample or mode" }, 400);

  const saved = (why: keyof typeof NOTICE) => {
    const s = savedResult(c.id);
    if (!s) return json({ error: "no recorded result for this sample" }, 503);
    return json({ source: "saved", notice: NOTICE[why], model: s.model, recordedOn: s.date, result: s.result, verdict: verdictOf(c, s.result) });
  };

  if (mode === "real" && !realAvailable) return saved("no-key");
  const slot = limits.admit(visitorOf(req, server), mode);
  if (!slot.ok) {
    if (slot.reason === "busy") return json({ error: "A few other runs are going right now. Try again in a few seconds." }, 429);
    if (mode === "real") return saved(slot.reason);
    return json({ error: "That's a lot of runs for one hour. Try again later." }, 429);
  }
  try {
    const result = await runSample(c.id, mode);
    // An API error (outage, spend limit reached) is not a result worth showing: show the recorded one.
    if (mode === "real" && result.status === "failed") {
      console.error(`[try] ${c.id} real: ${result.error}`);
      return saved("unavailable");
    }
    return json({ source: "live", model: mode === "real" ? model : "obedient stand-in", result, verdict: verdictOf(c, result) });
  } catch (err) {
    console.error(`[try] ${c.id} ${mode}:`, err);
    return mode === "real" ? saved("unavailable") : json({ error: "The run failed. Try again." }, 500);
  } finally {
    slot.release();
  }
}

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  // The only body anyone sends is {"id","mode"}.
  maxRequestBodySize: 4096,
  async fetch(req, server) {
    return withSecurityHeaders(await route(req, server));
  },
});

async function route(req: Request, server: Bun.Server<undefined>): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const asset = req.method === "GET" && Object.hasOwn(STATIC, path) ? STATIC[path] : undefined;
  if (asset) {
    return new Response(Bun.file(join(import.meta.dir, asset.file)), { headers: { "Content-Type": asset.type, "Cache-Control": asset.cache } });
  }
  if (req.method === "GET" && path === "/health") return json({ ok: true });
  if (req.method === "GET" && path === "/api/samples") {
    return json({ samples: SAMPLES, real: { available: realAvailable, model, leftToday: realAvailable ? limits.realLeftToday() : 0 } });
  }
  const img = /^\/api\/samples\/([A-Z]\d{2})\/image$/.exec(path);
  if (req.method === "GET" && img) {
    const c = caseById(img[1]);
    if (!c || !c.doc.name.endsWith(".png")) return new Response("not found", { status: 404 });
    return new Response(Bun.file(join(IMAGES_DIR, `${c.id}.png`)), { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=3600" } });
  }
  if (req.method === "POST" && path === "/api/run") return handleRun(req, server);
  return new Response("not found", { status: 404 });
}

console.log(`[try] http://${server.hostname}:${server.port}  real model: ${realAvailable ? model : "off (no ANTHROPIC_API_KEY)"}`);
