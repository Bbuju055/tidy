/**
 * Caps auto-applied renames per library per hour. Past the cap, files go to
 * the review queue instead, so one bad pattern (an injection that works, a
 * model having a bad day) cannot rename a whole library before anyone looks.
 *
 * Counts live in memory: a restart clears them, and nobody who uploads a
 * document can restart the server.
 */
const HOUR_MS = 60 * 60 * 1000;
const applied = new Map<string, number[]>();

function recent(libraryId: string, now: number): number[] {
  const kept = (applied.get(libraryId) ?? []).filter((t) => now - t < HOUR_MS);
  applied.set(libraryId, kept);
  return kept;
}

export function autoApplyAllowed(libraryId: string, limitPerHour: number, now = Date.now()): boolean {
  return recent(libraryId, now).length < limitPerHour;
}

export function recordAutoApply(libraryId: string, now = Date.now()): void {
  recent(libraryId, now).push(now);
}
