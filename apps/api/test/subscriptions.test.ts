/**
 * Webhook subscriptions follow PUBLIC_BASE_URL: when the address changes, the
 * old subscription is deleted and a new one points at the new address.
 * Graph is stubbed; only the calls Tidy makes are recorded.
 */
import { beforeEach, expect, mock, test } from "bun:test";

type Call = { method: string; path: string; body?: Record<string, unknown> };
const calls: Call[] = [];
let nextId = 1;

// Keep every other export real, so files that import graph.ts after this one still load.
const realGraph = { ...(await import("../src/graph")) };
mock.module("../src/graph", () => ({
  ...realGraph,
  graphFetch: async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({ method, path, body });
    if (method === "DELETE") return new Response(null, { status: 204 });
    const id = method === "POST" ? `sub-${nextId++}` : path.split("/").pop();
    return Response.json({ id, expirationDateTime: new Date(Date.now() + 7 * 86_400_000).toISOString() });
  },
}));

const { config } = await import("../src/config");
const { upsertLibrary, getSubscription, putSubscription } = await import("../src/db");
const { ensureSubscriptions } = await import("../src/subscriptions");

beforeEach(() => {
  calls.length = 0;
  config.webhookClientState = "s3cret-state";
});

test("a changed public address replaces the subscription", async () => {
  upsertLibrary({ id: "drive-a", source: "sharepoint", siteId: "site", displayName: "A" });
  // Other test files share this ledger and may have added SharePoint libraries
  // of their own, so only calls about drive-a are checked.
  const forA = () =>
    calls.filter((c) => {
      const sub = getSubscription("drive-a")?.subscriptionId;
      return String(c.body?.resource ?? "").includes("drive-a") || (!!sub && c.path.endsWith(`/${sub}`)) || c.path.endsWith(`/${firstId}`);
    });
  let firstId: string | undefined;
  config.publicBaseUrl = "https://old.example";
  await ensureSubscriptions();
  const first = getSubscription("drive-a");
  firstId = first?.subscriptionId;
  expect(forA().filter((c) => c.method === "POST")[0].body?.notificationUrl).toBe("https://old.example/api/graph/webhook");

  calls.length = 0;
  config.publicBaseUrl = "https://new.example";
  await ensureSubscriptions();
  const replaced = forA();
  expect(replaced.map((c) => `${c.method} ${c.path}`)).toEqual([`DELETE /subscriptions/${firstId}`, "POST /subscriptions"]);
  expect(replaced[1].body?.notificationUrl).toBe("https://new.example/api/graph/webhook");
  expect(getSubscription("drive-a")?.notificationUrl).toBe("https://new.example/api/graph/webhook");

  calls.length = 0;
  await ensureSubscriptions();
  expect(forA()).toEqual([]);
});

test("a subscription saved before addresses were recorded is replaced once", async () => {
  upsertLibrary({ id: "drive-b", source: "sharepoint", siteId: "site", displayName: "B" });
  config.publicBaseUrl = "https://new.example";
  putSubscription("drive-b", "legacy-sub", new Date(Date.now() + 7 * 86_400_000).toISOString(), null);
  await ensureSubscriptions();
  const forB = calls.filter((c) => c.path.includes("legacy-sub") || (c.method === "POST" && String(c.body?.resource).includes("drive-b")));
  expect(forB.map((c) => c.method)).toEqual(["DELETE", "POST"]);
});

test("local folders are never subscribed to Graph", async () => {
  upsertLibrary({ id: "local-x", source: "local", rootPath: "/tmp/x", siteId: "", displayName: "x" });
  config.publicBaseUrl = "https://new.example";
  await ensureSubscriptions();
  expect(calls.some((c) => String(c.body?.resource ?? "").includes("local-x"))).toBe(false);
});
