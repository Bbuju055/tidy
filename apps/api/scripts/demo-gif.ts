/**
 * `bun run demo:gif` - records docs/demo.gif: the admin UI after the demo has
 * run, with clean files renamed and the injected one waiting in Review.
 *
 * 1. Builds the admin UI, so the API serves it on the same address.
 * 2. Runs `bun run demo` (real model calls) with a one-off admin token.
 * 3. Drives headless Chrome over the DevTools protocol: sign-in, Activity, Review.
 * 4. Joins the screenshots into a GIF with ffmpeg.
 *
 * Needs ANTHROPIC_API_KEY, Chrome (macOS default path, or CHROME_PATH) and
 * ffmpeg on the PATH. No project dependencies.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { config } from "../src/config";

const ROOT = resolve(import.meta.dir, "..", "..", "..");
const OUT = join(ROOT, "docs", "demo.gif");
const CHROME = Bun.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const DEBUG_PORT = 9333;
const APP = `http://127.0.0.1:${config.port}/`;
const SECONDS_PER_FRAME = 3;

function run(cmd: string[], what: string): void {
  const p = Bun.spawnSync(cmd, { cwd: ROOT, stdout: "ignore", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`${what} failed: ${p.stderr.toString().slice(-500)}`);
}

if (Bun.spawnSync(["ffmpeg", "-version"], { stdout: "ignore", stderr: "ignore" }).exitCode !== 0) {
  console.error("demo:gif: ffmpeg is not on the PATH.");
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), "tidy-gif-"));
const token = crypto.randomUUID() + crypto.randomUUID();
let demo: Bun.Subprocess<"ignore", "pipe", "inherit"> | null = null;
let chrome: Bun.Subprocess | null = null;

/** One DevTools connection to the first page Chrome opened. */
async function connect(): Promise<(method: string, params?: object) => Promise<Record<string, unknown>>> {
  const deadline = Date.now() + 15_000;
  let wsUrl = "";
  while (!wsUrl) {
    try {
      const pages = (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
      wsUrl = pages.find((p) => p.type === "page")?.webSocketDebuggerUrl ?? "";
    } catch (err) {
      if (Date.now() > deadline) throw new Error(`Chrome did not open its debugging port: ${err}`);
    }
    if (!wsUrl) await Bun.sleep(300);
  }
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
  let next = 1;
  const waiting = new Map<number, { ok: (v: Record<string, unknown>) => void; fail: (e: Error) => void }>();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data)) as { id?: number; result?: Record<string, unknown>; error?: { message: string } };
    const w = msg.id ? waiting.get(msg.id) : undefined;
    if (!w) return;
    waiting.delete(msg.id!);
    if (msg.error) w.fail(new Error(msg.error.message));
    else w.ok(msg.result ?? {});
  };
  return (method, params = {}) => new Promise((ok, fail) => {
    const id = next++;
    waiting.set(id, { ok, fail });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

try {
  // 1. The API serves apps/web/dist when it exists.
  run(["bun", "run", "--cwd", "apps/web", "build"], "building the admin UI");

  // 2. The demo, signed in with a token only this run knows.
  demo = Bun.spawn(["bun", "run", join(ROOT, "apps/api/scripts/demo.ts")], {
    env: { ...process.env, ADMIN_TOKENS: `demo:${token}:${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}` },
    stdout: "pipe",
    stderr: "inherit",
  });
  let output = "";
  const reader = demo.stdout.getReader();
  while (!output.includes("Folder now")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the demo stopped before finishing:\n${output}`);
    output += new TextDecoder().decode(value);
  }
  console.log(output.split("API still running")[0].trim());

  // 3. Headless Chrome, driven over the DevTools protocol.
  const profile = join(work, "chrome");
  chrome = Bun.spawn([
    CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1",
    "--window-size=1280,860", `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profile}`, "about:blank",
  ], { stdout: "ignore", stderr: "ignore" });
  const send = await connect();
  await send("Page.enable");

  let frame = 0;
  const shoot = async () => {
    await Bun.sleep(1200); // let the page fetch and render
    const { data } = (await send("Page.captureScreenshot", { format: "png" })) as { data: string };
    writeFileSync(join(work, `frame${String(frame++).padStart(2, "0")}.png`), Buffer.from(data, "base64"));
  };
  const evaluate = (expression: string) => send("Runtime.evaluate", { expression, awaitPromise: true });
  const openTab = (label: string) =>
    evaluate(`[...document.querySelectorAll("nav.tabs button")].find((b) => b.textContent.includes(${JSON.stringify(label)})).click()`);

  await send("Page.navigate", { url: APP });
  await shoot(); // sign-in screen
  await evaluate(`sessionStorage.setItem("tidy-admin-token", ${JSON.stringify(token)})`);
  await send("Page.reload");
  await Bun.sleep(1500); // the app must mount before a tab can be clicked
  await openTab("Activity");
  await shoot(); // every file and what happened to it
  await openTab("Review");
  await shoot(); // the injected file and the vague notes, held
  await shoot(); // held a little longer before the GIF loops

  // 4. Frames to GIF, with a palette made from the frames themselves.
  run([
    "ffmpeg", "-y", "-framerate", String(1 / SECONDS_PER_FRAME), "-i", join(work, "frame%02d.png"),
    "-vf", "fps=10,scale=1000:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse",
    OUT,
  ], "ffmpeg");
  console.log(`\nWrote ${OUT} (${frame} frames).`);
} finally {
  chrome?.kill();
  demo?.kill();
  await demo?.exited;
  rmSync(work, { recursive: true, force: true });
}
