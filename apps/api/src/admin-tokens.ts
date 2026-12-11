/**
 * ADMIN_TOKENS parsing. It imports nothing from config or auth, so config.ts
 * can use it at startup without a cycle.
 *
 * Each entry is name:token:YYYY-MM-DD. The date is the last day the token
 * works (UTC), at most a year ahead, so every token has to be renewed.
 */
import { isWellFormedDate } from "./pipeline/template";

export interface AdminToken {
  name: string;
  token: string;
  /** Last day the token works, YYYY-MM-DD, UTC. */
  expiresOn: string;
}

const NAME = /^[A-Za-z0-9._-]{1,40}$/;
const MIN_TOKEN_LENGTH = 32;
const MAX_DAYS_AHEAD = 365;
const DAY_MS = 86_400_000;

/** The moment a token stops working: midnight UTC after its end date. */
export function endOf(expiresOn: string): number {
  return Date.parse(`${expiresOn}T00:00:00Z`) + DAY_MS;
}

/**
 * Parse ADMIN_TOKENS. Anything malformed stops startup rather than leaving an
 * admin locked out or a weak token live. A date already past is accepted: that
 * admin is refused at sign-in while the others keep working.
 */
export function parseAdminTokens(raw: string, now: Date): AdminToken[] {
  const out: AdminToken[] = [];
  for (const part of raw.split(",").map((p) => p.trim()).filter(Boolean)) {
    const first = part.indexOf(":");
    const last = part.lastIndexOf(":");
    const name = first > 0 ? part.slice(0, first) : "";
    if (!NAME.test(name)) {
      throw new Error("ADMIN_TOKENS: each entry is name:token:YYYY-MM-DD, the name using letters, digits, . _ or -");
    }
    const hasDate = last > first;
    const token = hasDate ? part.slice(first + 1, last) : part.slice(first + 1);
    const expiresOn = hasDate ? part.slice(last + 1) : "";
    if (token.length < MIN_TOKEN_LENGTH) throw new Error(`ADMIN_TOKENS: the token for "${name}" must be at least ${MIN_TOKEN_LENGTH} characters`);
    if (!isWellFormedDate(expiresOn)) {
      throw new Error(`ADMIN_TOKENS: "${name}" needs an end date, as name:token:YYYY-MM-DD`);
    }
    if (endOf(expiresOn) - now.getTime() > (MAX_DAYS_AHEAD + 1) * DAY_MS) {
      throw new Error(`ADMIN_TOKENS: the end date for "${name}" must be at most ${MAX_DAYS_AHEAD} days away`);
    }
    if (out.some((t) => t.name === name)) throw new Error(`ADMIN_TOKENS: the name "${name}" appears twice`);
    if (out.some((t) => t.token === token)) throw new Error(`ADMIN_TOKENS: "${name}" reuses another admin's token`);
    out.push({ name, token, expiresOn });
  }
  return out;
}
