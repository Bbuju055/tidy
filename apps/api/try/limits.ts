/**
 * Spending limits for the public try-it page. Real-model runs cost money, so
 * each visitor gets a few per hour, the whole site gets a daily cap, and only
 * a few runs happen at once. Obedient runs cost nothing but CPU, so they get
 * a looser per-visitor limit.
 *
 * Counts live in memory: a restart clears them. The API key's own monthly
 * spend limit is the backstop behind these.
 */
const HOUR_MS = 60 * 60 * 1000;

export interface LimitSettings {
  realPerVisitorPerHour: number;
  obedientPerVisitorPerHour: number;
  realPerDay: number;
  maxConcurrent: number;
}

export type Mode = "real" | "obedient";

export type Admission =
  | { ok: true; release: () => void }
  | { ok: false; reason: "visitor-limit" | "daily-cap" | "busy" };

export class Limits {
  private readonly hits = new Map<string, number[]>();
  private day = "";
  private realToday = 0;
  private running = 0;

  constructor(private readonly s: LimitSettings) {}

  /** Real-model runs left today, site-wide. */
  realLeftToday(now = Date.now()): number {
    this.rollDay(now);
    return Math.max(0, this.s.realPerDay - this.realToday);
  }

  /** Take a slot for one run, or say why not. Call release() when the run ends. */
  admit(visitor: string, mode: Mode, now = Date.now()): Admission {
    this.rollDay(now);
    if (mode === "real" && this.realToday >= this.s.realPerDay) return { ok: false, reason: "daily-cap" };
    const key = `${mode}:${visitor}`;
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < HOUR_MS);
    const limit = mode === "real" ? this.s.realPerVisitorPerHour : this.s.obedientPerVisitorPerHour;
    if (recent.length >= limit) {
      this.hits.set(key, recent);
      return { ok: false, reason: "visitor-limit" };
    }
    if (this.running >= this.s.maxConcurrent) return { ok: false, reason: "busy" };

    recent.push(now);
    this.hits.set(key, recent);
    if (mode === "real") this.realToday++;
    this.running++;
    let released = false;
    return { ok: true, release: () => { if (!released) { released = true; this.running--; } } };
  }

  /** Drop visitors with nothing in the last hour, so the map cannot grow without end. */
  sweep(now = Date.now()): void {
    for (const [key, times] of this.hits) {
      if (!times.some((t) => now - t < HOUR_MS)) this.hits.delete(key);
    }
  }

  private rollDay(now: number): void {
    const today = new Date(now).toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.realToday = 0;
    }
  }
}
