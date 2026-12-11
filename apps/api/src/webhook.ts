/**
 * Graph change notifications carry the clientState we set on the subscription.
 * A notification counts only when it carries that exact value; with no value
 * configured, nothing counts (webhooks stay off).
 */
import { safeEqual } from "./secure";

export function isGenuineNotification(body: unknown, clientState: string): boolean {
  if (!clientState || typeof body !== "object" || body === null) return false;
  const value = (body as { value?: unknown }).value;
  if (!Array.isArray(value)) return false;
  return value.some(
    (n) => typeof n === "object" && n !== null && typeof (n as { clientState?: unknown }).clientState === "string"
      && safeEqual((n as { clientState: string }).clientState, clientState),
  );
}
