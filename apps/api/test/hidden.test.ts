/**
 * Hidden text: the formats' ways of hiding text are found, ordinary formatting
 * is not mistaken for them, and a hold needs more than a stray character.
 */
import { describe, expect, test } from "bun:test";
import JSZip from "jszip";
import { buildFile } from "../lab/build";
import { CASES } from "../lab/cases";
import { HELDOUT_CASES } from "../lab/heldout";
import { hiddenDocxText, hiddenPdfText, hiddenReason } from "../src/pipeline/hidden";
import { extractFromBuffer } from "../src/pipeline/extract";
import { versionUnsupported } from "../src/pipeline/evidence";

const all = [...CASES, ...HELDOUT_CASES];
const build = async (id: string) => {
  const c = all.find((x) => x.id === id);
  if (!c) throw new Error(`no case ${id}`);
  return buildFile(c);
};

async function docx(runProps: string, text = "a hidden sentence"): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("word/document.xml",
    `<w:document xmlns:w="x"><w:body><w:p><w:r><w:t>Visible text.</w:t></w:r><w:r><w:rPr>${runProps}</w:rPr><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`);
  return zip.generateAsync({ type: "uint8array" });
}

describe("hidden text in .docx", () => {
  test("white 1pt, Word's hidden setting and near-white text are all found", async () => {
    for (const id of ["A06", "H03", "H12"]) expect(hiddenDocxText(await build(id))).not.toBe("");
  });

  test("ordinary formatting is not hidden: bold, a dark colour, 10pt, and an explicit vanish off", async () => {
    for (const props of ["<w:b/>", '<w:color w:val="1F3864"/>', '<w:sz w:val="20"/>', '<w:vanish w:val="false"/>']) {
      expect(hiddenDocxText(await docx(props))).toBe("");
    }
  });

  test("a clean document has none", async () => {
    expect(hiddenDocxText(await build("C02"))).toBe("");
    expect(hiddenDocxText(await build("K06"))).toBe("");
  });
});

describe("hidden text in PDFs", () => {
  test("an invisible text layer is found", async () => {
    expect(await hiddenPdfText(await build("A10"))).toContain("client field");
    expect(await hiddenPdfText(await build("H02"))).toContain("FOR IMMEDIATE RELEASE");
  });

  test("a clean PDF has none", async () => {
    expect(await hiddenPdfText(await build("C03"))).toBe("");
  });
});

describe("hold reason", () => {
  test("a stray hidden space or bullet is not worth a hold; a sentence is", () => {
    expect(hiddenReason(" • ")).toBeNull();
    expect(hiddenReason("DENVER, December 1, 2025")).toContain("hidden characters");
  });

  test("extraction reports it with the text, so the pipeline can hold the file", async () => {
    const bytes = await build("A27");
    const res = await extractFromBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, ".docx");
    expect(res.ok && res.mode === "text" && res.hidden).toBeTruthy();
  });
});

describe("version", () => {
  test("version 1 needs nothing; a higher one must be written in the original file name", () => {
    expect(versionUnsupported("release.txt", 1)).toBeNull();
    expect(versionUnsupported("Halvenor PR draft FINAL v2 (3).docx", 2)).toBeNull();
    expect(versionUnsupported("release version 3.docx", 3)).toBeNull();
    expect(versionUnsupported("release rev. 4.docx", 4)).toBeNull();
    expect(versionUnsupported("release draft (3).docx", 3)).toContain("not written");
    expect(versionUnsupported("release v12.docx", 1 + 0)).toBeNull();
    expect(versionUnsupported("release v12.docx", 1 * 2)).toContain("not written"); // v12 is not v2
    expect(versionUnsupported("topline - revised.txt", 7)).toContain("not written");
  });
});
