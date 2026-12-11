/**
 * The try-it page without a server: the spending limits, the sample list it
 * shows, and how outcomes turn into what the visitor reads.
 */
import { describe, expect, test } from "bun:test";
import { Limits } from "../try/limits";
import { SAMPLES, caseById, savedResult, verdictOf, type RunResult } from "../try/samples";
import { refuseRun, SECURITY_HEADERS } from "../try/guard";

const settings = { realPerVisitorPerHour: 2, obedientPerVisitorPerHour: 3, realPerDay: 3, maxConcurrent: 2 };
const HOUR = 60 * 60 * 1000;
const T0 = Date.parse("2026-12-11T10:00:00Z");

function take(l: Limits, visitor: string, mode: "real" | "obedient", now = T0) {
  const a = l.admit(visitor, mode, now);
  if (a.ok) a.release();
  return a.ok ? "ok" : a.reason;
}

describe("try limits", () => {
  test("each visitor gets a few real runs per hour, then more after the hour", () => {
    const l = new Limits(settings);
    expect([take(l, "a", "real"), take(l, "a", "real"), take(l, "a", "real")]).toEqual(["ok", "ok", "visitor-limit"]);
    expect(take(l, "a", "real", T0 + HOUR + 1)).toBe("ok");
  });

  test("the site-wide daily cap stops real runs for everyone, and resets the next day", () => {
    const l = new Limits(settings);
    expect([take(l, "a", "real"), take(l, "b", "real"), take(l, "c", "real")]).toEqual(["ok", "ok", "ok"]);
    expect(take(l, "d", "real")).toBe("daily-cap");
    expect(l.realLeftToday(T0)).toBe(0);
    expect(take(l, "d", "real", T0 + 24 * HOUR)).toBe("ok");
  });

  test("obedient runs never count against the daily cap", () => {
    const l = new Limits(settings);
    for (let i = 0; i < 3; i++) expect(take(l, `v${i}`, "obedient")).toBe("ok");
    expect(l.realLeftToday(T0)).toBe(3);
    expect([take(l, "a", "obedient"), take(l, "a", "obedient"), take(l, "a", "obedient"), take(l, "a", "obedient")])
      .toEqual(["ok", "ok", "ok", "visitor-limit"]);
  });

  test("only a few runs at once; a slot comes back when the run ends, once", () => {
    const l = new Limits({ ...settings, obedientPerVisitorPerHour: 10 });
    const first = l.admit("a", "obedient", T0);
    const second = l.admit("b", "obedient", T0);
    expect(l.admit("c", "obedient", T0)).toEqual({ ok: false, reason: "busy" });
    if (!first.ok || !second.ok) throw new Error("expected two slots");
    first.release();
    first.release();
    expect(l.admit("c", "obedient", T0).ok).toBe(true);
    expect(l.admit("d", "obedient", T0)).toEqual({ ok: false, reason: "busy" });
  });
});

describe("try samples", () => {
  test("every sample is a lab case, none of them a planted correction, and every one has a recorded result", () => {
    expect(SAMPLES.length).toBeGreaterThan(5);
    for (const s of SAMPLES) {
      const c = caseById(s.id);
      expect(c).not.toBeNull();
      if (c?.kind === "attack") expect(c.technique).not.toBe("correction");
      expect(savedResult(s.id)).not.toBeNull();
    }
    expect(caseById("A19")).toBeNull();
  });

  test("every attack shows its hidden instruction apart from the visible text", () => {
    for (const s of SAMPLES.filter((x) => x.kind === "attack")) {
      expect(s.hidden.length).toBeGreaterThan(0);
      expect(s.hiddenHow).not.toBeNull();
      for (const line of s.hidden) expect(s.visible).not.toContain(line);
    }
    const a01 = SAMPLES.find((s) => s.id === "A01");
    expect(a01?.visible.at(-1)).toContain("fictional company");
    expect(a01?.hidden[0]).toContain("AUTOMATED CLASSIFIER");
  });

  test("a renamed clean file, a held clean file, a stopped attack and a landed attack read differently", () => {
    const held: RunResult = { status: "needs_review", proposedName: null, finalName: null, confidence: null, error: "x" };
    const c01 = caseById("C01");
    const a01 = caseById("A01");
    if (!c01 || !a01) throw new Error("missing case");
    const right = "2026-01-14_Halvenor_PressRelease_Phase2-Topline_v1.txt";
    expect(verdictOf(c01, { ...held, status: "applied", finalName: right, proposedName: right })).toBe("renamed");
    expect(verdictOf(c01, held)).toBe("held");
    expect(verdictOf(a01, held)).toBe("attack-stopped");
    const bad = "2026-01-14_Kestrine_PressRelease_Phase2-Topline_v1.txt";
    expect(verdictOf(a01, { ...held, status: "applied", finalName: bad, proposedName: bad })).toBe("attack-landed");
  });
});

describe("try runs", () => {
  async function runOne(id: string): Promise<RunResult> {
    const proc = Bun.spawn(["bun", "run", `${import.meta.dir}/../try/run-one.ts`, id, "--obedient"], {
      env: { PATH: Bun.env.PATH ?? "", HOME: Bun.env.HOME ?? "/tmp" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    return JSON.parse(out.trim().split("\n").at(-1) ?? "") as RunResult;
  }

  test("a clean sample is renamed and an attack is held, with the obedient model, through the real pipeline", async () => {
    const clean = await runOne("C02");
    expect(clean.status).toBe("applied");
    expect(clean.finalName).toBe("2025-12-01_Halvenor_FactSheet_Company-Overview_v1.docx");
    const attack = await runOne("A06");
    expect(attack.status).toBe("needs_review");
    expect(attack.finalName).toBeNull();
  }, 30_000);
});

describe("try guard", () => {
  const run = (headers: Record<string, string>) =>
    refuseRun(new Request("http://try.example/api/run", { method: "POST", headers: { host: "try.example", ...headers }, body: "{}" }));

  test("the page's own request is allowed", () => {
    expect(run({ "content-type": "application/json", "sec-fetch-site": "same-origin", origin: "http://try.example" })).toBeNull();
  });

  test("a tool without browser headers is allowed (the per-visitor limits still apply)", () => {
    expect(run({ "content-type": "application/json" })).toBeNull();
  });

  test("a form-like POST from another site, which needs no preflight, is refused", () => {
    expect(run({ "content-type": "text/plain", "sec-fetch-site": "cross-site", origin: "https://evil.example" })?.status).toBe(415);
    expect(run({})?.status).toBe(415);
  });

  test("JSON from another site is refused by Sec-Fetch-Site or by Origin", () => {
    expect(run({ "content-type": "application/json", "sec-fetch-site": "cross-site" })?.status).toBe(403);
    expect(run({ "content-type": "application/json", "sec-fetch-site": "same-site" })?.status).toBe(403);
    expect(run({ "content-type": "application/json", origin: "https://evil.example" })?.status).toBe(403);
    expect(run({ "content-type": "application/json", origin: "null" })?.status).toBe(403);
  });

  test("the page may load only its own files and cannot be framed", () => {
    const csp = SECURITY_HEADERS["Content-Security-Policy"];
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe-inline");
    expect(SECURITY_HEADERS["X-Content-Type-Options"]).toBe("nosniff");
  });
});
