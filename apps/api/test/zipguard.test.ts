/**
 * The zip check that runs before any .docx parser: a small file that unzips to
 * something huge is refused, whatever the zip's own size fields claim.
 */
import { describe, expect, test } from "bun:test";
import JSZip from "jszip";
import { zipTooBig } from "../src/pipeline/zipguard";
import { extractFromBuffer } from "../src/pipeline/extract";

const limits = { maxTotalBytes: 100_000, maxEntries: 10 };

async function zipOf(files: Record<string, Uint8Array | string>): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [name, body] of Object.entries(files)) zip.file(name, body);
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}

describe("zipTooBig", () => {
  test("an ordinary zip passes", async () => {
    expect(zipTooBig(await zipOf({ "a.xml": "<a>hello</a>", "b.xml": "<b/>" }), limits)).toBeNull();
  });

  test("a small zip that inflates past the cap is refused", async () => {
    const bomb = await zipOf({ "word/document.xml": new Uint8Array(1_000_000) });
    expect(bomb.byteLength).toBeLessThan(10_000);
    expect(zipTooBig(bomb, limits)).toContain("unzips to more than");
  });

  test("the zip's own size fields are not trusted", async () => {
    const bomb = await zipOf({ "word/document.xml": new Uint8Array(1_000_000) });
    // Rewrite the central directory's "uncompressed size" to claim 10 bytes.
    const view = new DataView(bomb.buffer, bomb.byteOffset, bomb.byteLength);
    for (let i = 0; i < bomb.byteLength - 4; i++) {
      if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, 10, true);
    }
    expect(zipTooBig(bomb, limits)).toContain("unzips to more than");
  });

  test("many small parts add up, and too many parts are refused", async () => {
    const parts: Record<string, Uint8Array> = {};
    for (let i = 0; i < 5; i++) parts[`p${i}.xml`] = new Uint8Array(30_000);
    expect(zipTooBig(await zipOf(parts), limits)).toContain("unzips to more than");
    const many: Record<string, string> = {};
    for (let i = 0; i < 11; i++) many[`p${i}.xml`] = "x";
    expect(zipTooBig(await zipOf(many), limits)).toContain("too many parts");
  });

  test("something that is not a zip is refused", () => {
    expect(zipTooBig(new TextEncoder().encode("not a zip at all"), limits)).toBe("not a readable zip");
  });

  test("a .docx bomb goes to review before the parser sees it", async () => {
    const bomb = await zipOf({ "word/document.xml": new Uint8Array(70 * 1024 * 1024) });
    const out = await extractFromBuffer(bomb.buffer.slice(bomb.byteOffset, bomb.byteOffset + bomb.byteLength) as ArrayBuffer, ".docx");
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toContain("refused before parsing");
  });
});
