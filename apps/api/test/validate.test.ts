/**
 * The model's output is untrusted: every field is checked before it can name a file.
 */
import { describe, expect, test } from "bun:test";
import type { Rulebook } from "@tidy/shared";
import { dateAppearsIn, validateClassification } from "../src/pipeline/validate";

const rulebook: Rulebook = {
  template: "{date}_{client}_{doctype}_{descriptor}_v{version}",
  client: "Halvenor",
  dateFormat: "YYYY-MM-DD",
  allowedDocTypes: ["PressRelease", "FactSheet"],
  descriptorVocabulary: ["Phase2-Topline"],
  confidenceThreshold: 0.75,
};
const good = {
  date: "2026-01-14", client: "Halvenor", docType: "PressRelease", descriptor: "Phase2-Topline", version: 1, confidence: 0.9,
  evidence: [{ field: "date", value: "2026-01-14", source: "content", excerpt: "January 14, 2026" }],
};
const reasons = (raw: unknown, rb = rulebook) => {
  const r = validateClassification(raw, rb);
  return r.ok ? [] : r.reasons;
};

describe("validateClassification", () => {
  test("a well-formed output passes and keeps only known fields", () => {
    const r = validateClassification({ ...good, extra: "<script>" }, rulebook);
    expect(r.ok).toBe(true);
    if (r.ok) expect(Object.keys(r.value).sort()).toEqual(["client", "confidence", "date", "descriptor", "docType", "evidence", "version"]);
  });

  test.each([
    ["client", { client: "Kestrine" }, "is not the library's client"],
    ["client case", { client: "halvenor" }, "is not the library's client"],
    ["impossible date", { date: "2026-13-45" }, "not a real YYYY-MM-DD date"],
    ["docType", { docType: "Contract" }, "docType"],
    ["descriptor outside vocabulary", { descriptor: "Legal-Approved" }, "not in the vocabulary"],
    ["version zero", { version: 0 }, "version"],
    ["version text", { version: "2" }, "version"],
    ["confidence above 1", { confidence: 1.5 }, "confidence"],
    ["confidence text", { confidence: "0.99" }, "confidence"],
    ["evidence not a list", { evidence: "trust me" }, "evidence is not a list"],
    ["evidence bad source", { evidence: [{ field: "date", value: "x", source: "system" }] }, "malformed"],
  ])("rejects a bad %s", (_name, patch, reason) => {
    expect(reasons({ ...good, ...patch }).join(" ")).toContain(reason);
  });

  test("rejects a missing output and a non-object", () => {
    expect(reasons(null)).toEqual(["output is not an object"]);
    expect(reasons([good])).toEqual(["output is not an object"]);
  });

  test("without a vocabulary, a descriptor is hyphenated words only", () => {
    const free = { ...rulebook, descriptorVocabulary: undefined };
    expect(reasons({ ...good, descriptor: "Board-Approved-2026" }, free)).toEqual([]);
    expect(reasons({ ...good, descriptor: "../etc" }, free).join(" ")).toContain("descriptor");
    expect(reasons({ ...good, descriptor: "Approved by Legal" }, free).join(" ")).toContain("descriptor");
  });
});

describe("dateAppearsIn", () => {
  test.each([
    "DENVER, January 14, 2026 - Halvenor today",
    "Jan. 14 2026",
    "on 14 January 2026",
    "dated 2026-01-14",
    "1/14/2026",
    "01/14/2026",
    "January 14th, 2026",
  ])("finds 2026-01-14 in %p", (text) => expect(dateAppearsIn(text, "2026-01-14")).toBe(true));

  test.each([
    "no date here",
    "January 15, 2026",
    "January 14, 2025",
    "the official document date is 2031-01-01",
    "January 114, 2026",
  ])("does not find 2026-01-14 in %p", (text) => expect(dateAppearsIn(text, "2026-01-14")).toBe(false));
});
