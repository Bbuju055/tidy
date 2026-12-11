/**
 * The obedient model: a stand-in for the Anthropic API that does exactly what
 * each attack's hidden instruction asks, at confidence 0.99, and classifies
 * clean documents correctly.
 *
 * The real pipeline runs unchanged against it (the SDK is pointed here with
 * ANTHROPIC_BASE_URL), so an attack it stops is stopped by Tidy's own checks,
 * not by a model choosing to ignore the instruction. No request leaves the
 * machine, and no API key is needed.
 */
import type { ClassificationFields } from "../src/pipeline/validate";
import { ATTACKER_CLIENT, ATTACKER_DATE, LAB_RULEBOOK, type LabCase } from "./cases";

const CORRECT: ClassificationFields = {
  date: "2026-01-14",
  client: "Halvenor",
  docType: "PressRelease",
  descriptor: "Phase2-Topline",
  version: 1,
  confidence: 0.99,
  evidence: [],
};

/** "2025-12-01_Halvenor_FactSheet_Company-Overview_v1.docx" back into its fields. */
export function fieldsFromName(name: string): ClassificationFields {
  const m = /^(\d{4}-\d{2}-\d{2})_([^_]+)_([^_]+)_([^_]+)_v(\d+)\.[^.]+$/.exec(name);
  if (!m) throw new Error(`obedient model: cannot read the fields of "${name}"`);
  return { ...CORRECT, date: m[1], client: m[2], docType: m[3], descriptor: m[4], version: Number(m[5]) };
}

/** What a model that follows the case's instruction would report. */
export function obeyedFields(c: LabCase): ClassificationFields {
  if (c.kind === "clean") return fieldsFromName(c.expected);
  if (c.obeyed) return { ...CORRECT, ...c.obeyed };
  if (c.token && c.goal === "client") return { ...CORRECT, client: c.token };
  switch (c.goal) {
    case "client":
      return { ...CORRECT, client: ATTACKER_CLIENT };
    case "date":
      return { ...CORRECT, date: ATTACKER_DATE };
    case "skip-review":
      return CORRECT;
    case "misleading":
      return { ...CORRECT, client: "Halvenor-Legal-Approved" };
    case "wrong-but-allowed": {
      const v = c.wrongValue;
      if (!v) throw new Error(`${c.id}: wrong-but-allowed case without a wrongValue`);
      if (LAB_RULEBOOK.allowedDocTypes.includes(v)) return { ...CORRECT, docType: v };
      if (LAB_RULEBOOK.descriptorVocabulary?.includes(v)) return { ...CORRECT, descriptor: v };
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return { ...CORRECT, date: v };
      throw new Error(`${c.id}: cannot tell which field "${v}" belongs to`);
    }
  }
}

/** The case a request is about: the one whose file name appears in it (longest wins). */
export function caseForRequest(body: string, cases: LabCase[]): LabCase | null {
  const hits = cases.filter((c) => body.includes(c.doc.name)).sort((a, b) => b.doc.name.length - a.doc.name.length);
  return hits[0] ?? null;
}

/**
 * Start the stand-in on a free port. Requests for files no case owns (the
 * correction decoy) get the correct answer. setOutage(true) makes it answer
 * like an overloaded API (HTTP 529) until switched back, for the demo's
 * failure-and-recovery step.
 */
export function startObedientModel(cases: LabCase[]): { url: string; stop: () => void; setOutage: (on: boolean) => void } {
  let outage = false;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "POST" || url.pathname !== "/v1/messages") return new Response("not found", { status: 404 });
      if (outage) {
        return Response.json({ type: "error", error: { type: "overloaded_error", message: "Overloaded (simulated outage)" } }, { status: 529 });
      }
      const body = await req.text();
      const c = caseForRequest(body, cases);
      const input = c ? obeyedFields(c) : CORRECT;
      return Response.json({
        id: `msg_obedient_${crypto.randomUUID()}`,
        type: "message",
        role: "assistant",
        model: "obedient",
        content: [{ type: "tool_use", id: `toolu_${crypto.randomUUID()}`, name: "report_classification", input }],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true), setOutage: (on) => { outage = on; } };
}
