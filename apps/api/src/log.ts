/**
 * Operational logs: one JSON object per line, so a log tool can filter by
 * event, library or ledger entry.
 *
 * What goes in, by design: event names, library and ledger ids, statuses,
 * short reason codes, counts, sizes and durations. What never goes in: file
 * names, proposed names, document text, model output, tokens or keys. A file
 * name can itself be personal data ("Smith divorce settlement.docx"), and the
 * ledger already holds every name for the people allowed to see it, so a log
 * line points at the ledger entry instead (GET /api/activity, entry id).
 */

export type LogLevel = "info" | "warn" | "error";
export type LogValue = string | number | boolean | null | undefined;
export interface LogEvent {
  time: string;
  level: LogLevel;
  event: string;
  [field: string]: LogValue;
}

type Sink = (e: LogEvent) => void;

const toConsole: Sink = (e) => {
  const line = JSON.stringify(e);
  if (e.level === "error") console.error(line);
  else if (e.level === "warn") console.warn(line);
  else console.log(line);
};

let sinks: Sink[] = [toConsole];

/** For tests and the attack lab: also (or only) send events to `sink`. Returns a function that removes it. */
export function addLogSink(sink: Sink, opts: { replaceConsole?: boolean } = {}): () => void {
  const before = sinks;
  sinks = opts.replaceConsole ? [sink] : [...sinks, sink];
  return () => { sinks = before; };
}

export function log(level: LogLevel, event: string, fields: Record<string, LogValue> = {}): void {
  const e: LogEvent = { time: new Date().toISOString(), level, event, ...fields };
  for (const sink of sinks) sink(e);
}

/**
 * An error as a log field: its class, and the HTTP status or system code when
 * it has one ("APIError 529", "Error ENOENT"). Never the message: a message
 * can quote anything, a file name or a path included. The full message is in
 * the ledger entry, where only admins read it.
 */
export function errorField(err: unknown): string {
  if (!(err instanceof Error)) return "non-error thrown";
  const e = err as Error & { status?: unknown; code?: unknown };
  const detail = typeof e.status === "number" ? ` ${e.status}` : typeof e.code === "string" ? ` ${e.code}` : "";
  return `${e.name}${detail}`;
}

/** An error for the ledger, which admins read: the class and message, capped. */
export function errorMessage(err: unknown): string {
  return (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).slice(0, 300);
}
