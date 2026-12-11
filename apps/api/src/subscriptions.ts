/**
 * Graph change-notification subscriptions - the "doorbell".
 *
 * Doorbells break silently: driveItem subscriptions expire on their own, so this
 * module owns the renewal job. Polling stays
 * on as backup regardless - a dropped subscription must never mean a lost file.
 *
 * Active only when PUBLIC_BASE_URL and WEBHOOK_CLIENT_STATE are both set (Graph
 * must be able to reach us over public HTTPS - a dev tunnel locally, the real
 * host in prod - and every notification must carry the client state).
 */
import { config } from "./config";
import { graphFetch } from "./graph";
import { deleteSubscription, getSubscription, listLibraries, putSubscription } from "./db";
import { errorField, log } from "./log";

/** driveItem subscriptions allow up to ~30 days; we stay well inside and renew early. */
const SUBSCRIPTION_TTL_HOURS = 24 * 7;
const RENEW_WHEN_UNDER_HOURS = 24;
const CHECK_INTERVAL_MS = 60 * 60 * 1000; // hourly

function notificationUrl(): string {
  return `${config.publicBaseUrl}/api/graph/webhook`;
}

function expirationFromNow(): string {
  return new Date(Date.now() + SUBSCRIPTION_TTL_HOURS * 3_600_000).toISOString();
}

interface GraphSubscription {
  id: string;
  expirationDateTime: string;
}

async function createSubscription(driveId: string): Promise<void> {
  const res = await graphFetch("/subscriptions", {
    method: "POST",
    body: JSON.stringify({
      changeType: "updated", // the only changeType driveItem supports
      notificationUrl: notificationUrl(),
      resource: `/drives/${driveId}/root`,
      expirationDateTime: expirationFromNow(),
      clientState: config.webhookClientState,
    }),
  });
  if (!res.ok) throw new Error(`subscription create failed (${res.status}): ${await res.text()}`);
  const sub = (await res.json()) as GraphSubscription;
  putSubscription(driveId, sub.id, sub.expirationDateTime, notificationUrl());
  log("info", "subscription.created", { library: driveId, subscription: sub.id, expires: sub.expirationDateTime });
}

/** Remove a subscription from Graph and the ledger. Already gone (404) counts as removed. */
async function removeSubscription(driveId: string, subscriptionId: string): Promise<void> {
  const res = await graphFetch(`/subscriptions/${subscriptionId}`, { method: "DELETE" });
  if (!res.ok && res.status !== 404) throw new Error(`subscription delete failed (${res.status}): ${await res.text()}`);
  deleteSubscription(driveId);
}

async function renewSubscription(driveId: string, subscriptionId: string, url: string): Promise<void> {
  const res = await graphFetch(`/subscriptions/${subscriptionId}`, {
    method: "PATCH",
    body: JSON.stringify({ expirationDateTime: expirationFromNow() }),
  });
  if (res.status === 404) {
    // Expired out from under us - the silent-death case. Recreate.
    log("warn", "subscription.gone", { subscription: subscriptionId });
    deleteSubscription(driveId);
    await createSubscription(driveId);
    return;
  }
  if (!res.ok) throw new Error(`subscription renew failed (${res.status}): ${await res.text()}`);
  const sub = (await res.json()) as GraphSubscription;
  putSubscription(driveId, sub.id, sub.expirationDateTime, url);
  log("info", "subscription.renewed", { subscription: sub.id, expires: sub.expirationDateTime });
}

/**
 * Create missing subscriptions, replace any pointing at an old address, and
 * renew any nearing expiry. Safe to call repeatedly. SharePoint libraries only:
 * local folders have nothing to subscribe to.
 */
export async function ensureSubscriptions(): Promise<void> {
  for (const lib of listLibraries().filter((l) => l.source === "sharepoint")) {
    try {
      const existing = getSubscription(lib.id);
      if (existing && existing.notificationUrl !== notificationUrl()) {
        // PUBLIC_BASE_URL changed (or the row predates recording it). Renewing
        // would keep notifications going to the old address, so start over.
        log("warn", "subscription.address_changed", { subscription: existing.subscriptionId });
        await removeSubscription(lib.id, existing.subscriptionId);
      }
      const current = getSubscription(lib.id);
      if (!current) {
        await createSubscription(lib.id);
        continue;
      }
      const hoursLeft = (new Date(current.expiresAt).getTime() - Date.now()) / 3_600_000;
      if (hoursLeft < RENEW_WHEN_UNDER_HOURS) {
        await renewSubscription(lib.id, current.subscriptionId, notificationUrl());
      }
    } catch (err) {
      log("error", "subscription.failed", { library: lib.id, error: errorField(err) });
    }
  }
}

export function startSubscriptionManager(): void {
  log("info", "subscription.webhooks_on");
  void ensureSubscriptions();
  setInterval(() => void ensureSubscriptions(), CHECK_INTERVAL_MS);
}
