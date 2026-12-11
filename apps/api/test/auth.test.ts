import { afterEach, expect, test } from "bun:test";
import { parseAdminTokens } from "../src/admin-tokens";
import { adminFor, tokensEndingSoon } from "../src/auth";
import { config } from "../src/config";
import { api } from "../src/routes";
import { asAdmin } from "./admin";

const LONG = "x".repeat(32);
const saved = config.adminTokens;
afterEach(() => { config.adminTokens = saved; });

const NOW = new Date("2026-12-11T12:00:00Z");

test("ADMIN_TOKENS parses named tokens with an end date and refuses weak or ambiguous ones", () => {
  expect(parseAdminTokens(`ana:${LONG}a:2027-03-01, ben:${LONG}b:2026-12-31`, NOW)).toEqual([
    { name: "ana", token: `${LONG}a`, expiresOn: "2027-03-01" },
    { name: "ben", token: `${LONG}b`, expiresOn: "2026-12-31" },
  ]);
  expect(parseAdminTokens("", NOW)).toEqual([]);
  expect(() => parseAdminTokens(`ana:short:2027-01-01`, NOW)).toThrow("at least 32");
  expect(() => parseAdminTokens(LONG, NOW)).toThrow("name:token:YYYY-MM-DD");
  expect(() => parseAdminTokens(`a na:${LONG}:2027-01-01`, NOW)).toThrow("name:token:YYYY-MM-DD");
  expect(() => parseAdminTokens(`ana:${LONG}a:2027-01-01,ana:${LONG}b:2027-01-01`, NOW)).toThrow("appears twice");
  expect(() => parseAdminTokens(`ana:${LONG}:2027-01-01,ben:${LONG}:2027-01-01`, NOW)).toThrow("reuses");
});

test("every token needs a real end date, at most a year away", () => {
  expect(() => parseAdminTokens(`ana:${LONG}`, NOW)).toThrow("end date");
  expect(() => parseAdminTokens(`ana:${LONG}:2027-02-30`, NOW)).toThrow("end date");
  expect(() => parseAdminTokens(`ana:${LONG}:2028-01-01`, NOW)).toThrow("at most 365 days");
  // Already past is allowed at startup: that admin is simply refused.
  expect(parseAdminTokens(`ana:${LONG}:2026-01-01`, NOW)[0].expiresOn).toBe("2026-01-01");
});

test("a token works through its end date, then is refused as expired", () => {
  const tokens = [{ name: "ana", token: `${LONG}a`, expiresOn: "2026-12-11" }, { name: "ben", token: `${LONG}b`, expiresOn: "2027-01-01" }];
  expect(adminFor(`${LONG}b`, tokens, NOW)).toEqual({ name: "ben" });
  expect(adminFor(`${LONG}a`, tokens, new Date("2026-12-11T23:59:59Z"))).toEqual({ name: "ana" });
  expect(adminFor(`${LONG}a`, tokens, new Date("2026-12-12T00:00:00Z"))).toEqual({ expiredOn: "2026-12-11" });
  expect(adminFor(`${LONG}c`, tokens, NOW)).toBeNull();
  expect(adminFor(LONG, tokens, NOW)).toBeNull();
});

test("tokens ending within two weeks are flagged for a startup warning", () => {
  const tokens = [
    { name: "soon", token: `${LONG}a`, expiresOn: "2026-12-20" },
    { name: "later", token: `${LONG}b`, expiresOn: "2027-06-01" },
    { name: "gone", token: `${LONG}c`, expiresOn: "2026-12-01" },
  ];
  expect(tokensEndingSoon(tokens, NOW).map((t) => t.name)).toEqual(["soon", "gone"]);
});

test("an expired token gets a 401 that says so", async () => {
  config.adminTokens = [{ name: "old", token: `${LONG}z`, expiresOn: "2020-01-01" }];
  const res = await api.request("/libraries", { headers: { Authorization: `Bearer ${LONG}z` } });
  expect(res.status).toBe(401);
  expect(await res.text()).toContain("expired on 2020-01-01");
});

test("admin routes need a valid token", async () => {
  expect((await api.request("/libraries")).status).toBe(401);
  expect((await api.request("/libraries", { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
  expect((await api.request("/libraries", { headers: { Authorization: `Basic ${LONG}` } })).status).toBe(401);
  expect((await asAdmin("/libraries")).status).toBe(200);
});

test("with no tokens configured, admin routes are off", async () => {
  config.adminTokens = [];
  expect((await asAdmin("/libraries")).status).toBe(503);
});

test("health stays open: it carries no file data", async () => {
  expect((await api.request("/health")).status).toBe(200);
});
