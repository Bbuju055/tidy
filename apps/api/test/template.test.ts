import { describe, expect, test } from "bun:test";
import type { Rulebook } from "@tidy/shared";
import { isWellFormedDate, renderTemplate } from "../src/pipeline/template";

const rulebook: Rulebook = {
  template: "{date}_{client}_{doctype}_{descriptor}_v{version}",
  client: "Halvenor",
  dateFormat: "YYYY-MM-DD",
  allowedDocTypes: ["PressRelease"],
  confidenceThreshold: 0.85,
};

describe("renderTemplate", () => {
  test("fills every placeholder", () => {
    const name = renderTemplate(rulebook, {
      date: "2026-01-14", client: "Halvenor", docType: "PressRelease", descriptor: "Phase2-Topline", version: 2,
    });
    expect(name).toBe("2026-01-14_Halvenor_PressRelease_Phase2-Topline_v2");
  });

  test("repeated placeholders are all replaced", () => {
    const name = renderTemplate({ ...rulebook, template: "{client}-{client}" }, {
      date: "2026-01-14", client: "Halvenor", docType: "PressRelease", descriptor: "x", version: 1,
    });
    expect(name).toBe("Halvenor-Halvenor");
  });
});

describe("isWellFormedDate", () => {
  test("accepts YYYY-MM-DD", () => expect(isWellFormedDate("2026-01-14")).toBe(true));
  test("accepts a leap day", () => expect(isWellFormedDate("2028-02-29")).toBe(true));
  test.each(["June XX, 2026", "2026-1-14", "14/01/2026", "", "2026-01-14T00:00", "2026-13-45", "2026-02-30", "2026-00-10"])(
    "rejects %p", (d) => expect(isWellFormedDate(d)).toBe(false),
  );
});
