/**
 * Admin sign-in: each admin has a named token, set in ADMIN_TOKENS as
 * "name:token:YYYY-MM-DD,...", the date being the token's last day. Every admin API call sends "Authorization: Bearer
 * <token>"; the name behind it is recorded on the actions it takes.
 *
 * Fails closed: with no tokens configured, the admin API answers 503.
 */
import type { MiddlewareHandler } from "hono";
import { config } from "./config";
import { safeEqual } from "./secure";
import { endOf, type AdminToken } from "./admin-tokens";

const WARN_DAYS = 14;

/**
 * Who a token belongs to: the admin's name, the date it expired, or null for
 * an unknown token. Every configured token is compared, in constant time.
 */
export function adminFor(token: string, tokens: AdminToken[], now: Date): { name: string } | { expiredOn: string } | null {
  let found: AdminToken | null = null;
  for (const t of tokens) if (safeEqual(token, t.token)) found = t;
  if (!found) return null;
  return now.getTime() < endOf(found.expiresOn) ? { name: found.name } : { expiredOn: found.expiresOn };
}

/** Tokens that end within two weeks, or already have: warned about at startup. */
export function tokensEndingSoon(tokens: AdminToken[], now: Date): AdminToken[] {
  return tokens.filter((t) => endOf(t.expiresOn) - now.getTime() < WARN_DAYS * 86_400_000);
}

export type AuthEnv = { Variables: { actor: string } };

export const requireAdmin: MiddlewareHandler<AuthEnv> = async (c, next) => {
  if (config.adminTokens.length === 0) {
    return c.json({ error: "the admin API is off: set ADMIN_TOKENS" }, 503);
  }
  const header = c.req.header("Authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  const who = token ? adminFor(token, config.adminTokens, new Date()) : null;
  if (!who) return c.json({ error: "sign in with your admin token" }, 401);
  if ("expiredOn" in who) {
    return c.json({ error: `this token expired on ${who.expiredOn}: ask whoever runs Tidy for a new one` }, 401);
  }
  c.set("actor", who.name);
  await next();
};
