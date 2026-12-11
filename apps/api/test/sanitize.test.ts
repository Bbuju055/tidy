import { describe, expect, test } from "bun:test";
import { extensionOf, sanitizeFileName, withCollisionSuffix } from "../src/pipeline/sanitize";

describe("sanitizeFileName", () => {
  test("replaces characters SharePoint forbids", () => {
    expect(sanitizeFileName('a"b*c:d<e>f?g|h#i%j.docx')).toBe("a-b-c-d-e-f-g-h-i-j.docx");
  });

  test("path separators can never survive (no traversal)", () => {
    expect(sanitizeFileName("../../etc/passwd")).toBe("-..-etc-passwd");
    expect(sanitizeFileName("..\\..\\x.docx")).not.toContain("\\");
    expect(sanitizeFileName("a/b.docx")).not.toContain("/");
  });

  test("a name made only of dots becomes empty, not '..'", () => {
    expect(sanitizeFileName("..")).toBe("");
    expect(sanitizeFileName(" . ")).toBe("");
  });

  test("strips leading/trailing dots and spaces, collapses whitespace", () => {
    expect(sanitizeFileName("  .report   final .docx. ")).toBe("report final .docx");
  });

  test("caps length but keeps the extension", () => {
    const out = sanitizeFileName(`${"x".repeat(300)}.docx`);
    expect(out.length).toBe(180);
    expect(out.endsWith(".docx")).toBe(true);
  });
});

describe("extensionOf", () => {
  test("lowercases", () => expect(extensionOf("A.DOCX")).toBe(".docx"));
  test("none", () => expect(extensionOf("README")).toBe(""));
  test("dotfile has no extension", () => expect(extensionOf(".env")).toBe(""));
});

describe("withCollisionSuffix", () => {
  test("before the extension", () => expect(withCollisionSuffix("a.docx", 2)).toBe("a (2).docx"));
  test("no extension", () => expect(withCollisionSuffix("a", 3)).toBe("a (3)"));
});
