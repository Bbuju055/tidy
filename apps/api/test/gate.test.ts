import { describe, expect, test } from "bun:test";
import { checkGate } from "../src/pipeline/gate";
import { getLedgerEntry } from "../src/db";
import type { SourceItem } from "../src/sources/types";

const lib = `gate-lib-${crypto.randomUUID()}`;
const item = (over: Partial<SourceItem> = {}): SourceItem => ({
  id: "item-1", name: "draft.docx", contentTag: "sha256:aaa", changeTag: "1:10", ...over,
});

describe("checkGate (idempotency)", () => {
  test("first sight passes and records a 'seen' ledger row", () => {
    const r = checkGate(lib, item());
    expect(r.verdict).toBe("pass");
    if (r.verdict === "pass") {
      const e = getLedgerEntry(r.ledgerId);
      expect(e?.status).toBe("seen");
      expect(e?.originalName).toBe("draft.docx");
      expect(e?.cTag).toBe("sha256:aaa");
      expect(e?.eTag).toBe("1:10");
    }
  });

  test("same content again is dropped - this is what closes the loop after our own rename", () => {
    const r = checkGate(lib, item({ name: "2026-01-14_Halvenor_PressRelease_x_v1.docx", changeTag: "2:10" }));
    expect(r.verdict).toBe("drop");
  });

  test("changed content passes again", () => {
    expect(checkGate(lib, item({ contentTag: "sha256:bbb" })).verdict).toBe("pass");
  });

  test("same item and content in a different library is separate", () => {
    expect(checkGate(`${lib}-other`, item()).verdict).toBe("pass");
  });
});
