import { createHash, timingSafeEqual } from "node:crypto";

/** Compare two secrets in constant time. Hashing first makes the lengths equal, so length is not leaked either. */
export function safeEqual(a: string, b: string): boolean {
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(a), digest(b));
}
