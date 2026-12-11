import { expect, test } from "bun:test";
import { autoApplyAllowed, recordAutoApply } from "../src/pipeline/ratelimit";

test("auto-apply stops at the hourly limit per library, and frees up after an hour", () => {
  const t0 = 1_000_000;
  for (let i = 0; i < 3; i++) {
    expect(autoApplyAllowed("lib-a", 3, t0)).toBe(true);
    recordAutoApply("lib-a", t0);
  }
  expect(autoApplyAllowed("lib-a", 3, t0)).toBe(false);
  expect(autoApplyAllowed("lib-b", 3, t0)).toBe(true);
  expect(autoApplyAllowed("lib-a", 3, t0 + 60 * 60 * 1000)).toBe(true);
});
