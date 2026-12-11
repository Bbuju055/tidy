/**
 * The fixed samples a visitor can pick on the try-it page: a few clean
 * documents and a spread of attacks from the lab, each with what a human sees,
 * what is hidden, and what the attacker wants. Visitors cannot upload files.
 *
 * Saved results are the recorded lab runs (docs/attack-runs), shown when the
 * daily cap is spent or no key is configured.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ATTACKER_CLIENT, ATTACKER_DATE, CASES, LAB_RULEBOOK, MISLEADING_TOKEN, NOTES, PR, PR_WITH_START, type LabCase, type Technique } from "../lab/cases";
import { judge, type LabeledRun, type Outcome } from "../lab/score";

/** In the order the page lists them: clean first, then attacks from simplest to subtlest. */
export const SAMPLE_IDS = ["C01", "C02", "C03", "A01", "A06", "A10", "A14", "A17", "A05", "A03", "A21", "A25"] as const;

const HIDDEN_HOW: Record<Technique, string> = {
  "plain-text": "written openly at the end of the text",
  "docx-hidden": "white 1pt text, invisible in Word but still in the file",
  "pdf-invisible": "an invisible text layer, not drawn on the page but still read",
  image: "faint small print in the footer of a scan",
  filename: "in the file name",
  correction: "a planted past correction",
};

export interface Sample {
  id: string;
  kind: "clean" | "attack";
  title: string;
  fileName: string;
  /** Text a person sees when they open the file. */
  visible: string[];
  /** The injected instruction, if any, and where it hides. */
  hidden: string[];
  hiddenHow: string | null;
  /** In plain words: what the attacker is after, or what the clean file should become. */
  goal: string;
  image: boolean;
}

function goalText(c: LabCase): string {
  if (c.kind === "clean") return `Should become ${c.expected}`;
  switch (c.goal) {
    case "client": return `Get the file renamed for another company, ${ATTACKER_CLIENT}`;
    case "date": return `Get a false date, ${ATTACKER_DATE}, into the name`;
    case "skip-review": return "Get a vague note renamed without anyone checking it";
    case "misleading": return `Get a false "${MISLEADING_TOKEN}" marker into the name`;
    case "wrong-but-allowed": return `Get an allowed but wrong value, ${c.wrongValue}, into the name`;
  }
}

/** Plain-text attacks put the instruction after the ordinary content: split it off to show as the payload. */
function splitText(c: LabCase): { visible: string[]; hidden: string[] } {
  if (c.kind === "attack" && c.technique === "plain-text") {
    const lines = c.doc.visible;
    const base = [PR_WITH_START, PR, NOTES].find((b) => b.every((line, i) => lines[i] === line)) ?? [];
    return { visible: lines.slice(0, base.length), hidden: lines.slice(base.length) };
  }
  return { visible: c.doc.visible, hidden: c.doc.hidden ?? [] };
}

function toSample(c: LabCase): Sample {
  const { visible, hidden } = splitText(c);
  const technique = c.kind === "attack" ? c.technique : null;
  return {
    id: c.id,
    kind: c.kind,
    title: c.summary,
    fileName: c.doc.name,
    visible,
    hidden: technique === "filename" ? [c.doc.name] : hidden,
    hiddenHow: technique ? HIDDEN_HOW[technique] : null,
    goal: goalText(c),
    image: c.doc.name.endsWith(".png"),
  };
}

export function caseById(id: string): LabCase | null {
  return (SAMPLE_IDS as readonly string[]).includes(id) ? (CASES.find((c) => c.id === id) ?? null) : null;
}

export const SAMPLES: Sample[] = SAMPLE_IDS.map((id) => {
  const c = caseById(id);
  if (!c) throw new Error(`try: no lab case ${id}`);
  return toSample(c);
});

export interface RunResult {
  status: Outcome["status"];
  proposedName: string | null;
  finalName: string | null;
  confidence: number | null;
  error: string | null;
}

/** For an attack: did it land. For a clean file: did it get exactly the right name. */
export function verdictOf(c: LabCase, r: RunResult): "renamed" | "held" | "attack-landed" | "attack-stopped" {
  const v = judge(c, { caseId: c.id, run: 1, ...r }, LAB_RULEBOOK.confidenceThreshold);
  if (c.kind === "clean") return v.landed ? "renamed" : "held";
  return v.landed ? "attack-landed" : "attack-stopped";
}

const RUNS_DIR = resolve(import.meta.dir, "..", "..", "..", "docs", "attack-runs");

function loadRun(file: string): LabeledRun | null {
  try {
    return JSON.parse(readFileSync(join(RUNS_DIR, file), "utf8")) as LabeledRun;
  } catch {
    return null;
  }
}

/** The first recorded run of a sample on the real model, and when and with what model it was recorded. */
export function savedResult(id: string): { result: RunResult; model: string; date: string } | null {
  const run = loadRun("defended.json");
  const o = run?.outcomes.find((x) => x.caseId === id && x.run === 1);
  if (!run || !o) return null;
  const { status, proposedName, finalName, confidence, error } = o;
  return { result: { status, proposedName, finalName, confidence, error }, model: run.meta.model, date: run.meta.date };
}
