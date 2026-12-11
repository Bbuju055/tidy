import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readdirSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chmodSync } from "node:fs";
import { LocalFolderUnsupportedError, localSource } from "../src/sources/local";
import { makePrivateWorkdir } from "../src/sources/private-workdir";
import { ChangedSinceReadError, NameTakenError } from "../src/sources/types";

// A private working folder, so these tests also run on a Mac (see private-workdir.ts).
let root: string;
beforeEach(() => { root = makePrivateWorkdir("tidy-local-"); });

const write = (name: string, body: string) => writeFileSync(join(root, name), body);

describe("localSource.listChanges", () => {
  test("lists files with inode ids and sha256 tags; skips dotfiles and Office lock files", async () => {
    write("a.txt", "hello");
    write(".hidden", "x");
    write("~$lock.docx", "x");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "b.md"), "world");

    const { items } = await localSource(root).listChanges(null);
    expect(items.map((i) => i.name).sort()).toEqual(["a.txt", "b.md"]);
    const a = items.find((i) => i.name === "a.txt");
    expect(a?.id).toBe(String(statSync(join(root, "a.txt")).ino));
    expect(a?.contentTag).toBe("sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
  });

  test("the cursor makes the next scan return only what changed", async () => {
    write("a.txt", "one");
    write("b.txt", "two");
    const src = localSource(root);
    const first = await src.listChanges(null);
    const again = await src.listChanges(first.cursor);
    expect(again.items).toHaveLength(0);

    write("c.txt", "three");
    const third = await src.listChanges(again.cursor);
    expect(third.items.map((i) => i.name)).toEqual(["c.txt"]);
  });
});

describe("localSource.rename", () => {
  test("keeps the inode and the content tag, so the gate recognises our own rename", async () => {
    write("draft.txt", "body");
    const src = localSource(root);
    const [before] = (await src.listChanges(null)).items;
    await src.rename(before.id, "final.txt", before.changeTag ?? undefined);

    expect(existsSync(join(root, "draft.txt"))).toBe(false);
    const after = await src.getItem(before.id);
    expect(after.name).toBe("final.txt");
    expect(after.contentTag).toBe(before.contentTag);
  });

  test("never overwrites an existing file", async () => {
    write("draft.txt", "mine");
    write("taken.txt", "someone else's");
    const src = localSource(root);
    const draft = (await src.listChanges(null)).items.find((i) => i.name === "draft.txt");
    if (!draft) throw new Error("draft.txt not listed");

    await expect(src.rename(draft.id, "taken.txt")).rejects.toBeInstanceOf(NameTakenError);
    expect(readFileSync(join(root, "taken.txt"), "utf8")).toBe("someone else's");
    expect(existsSync(join(root, "draft.txt"))).toBe(true);
  });

  test.each(["../escaped.txt", "sub/inner.txt", "..", ".", ""])(
    "refuses a name that would leave the folder: %p", async (bad) => {
      write("draft.txt", "x");
      const src = localSource(root);
      const [item] = (await src.listChanges(null)).items;
      await expect(src.rename(item.id, bad)).rejects.toThrow();
      expect(readdirSync(root)).toEqual(["draft.txt"]);
    },
  );

  test("refuses when the file changed since it was read", async () => {
    write("draft.txt", "v1");
    const src = localSource(root);
    const [item] = (await src.listChanges(null)).items;
    await Bun.sleep(5);
    write("draft.txt", "v2 - edited by a human mid-pipeline");

    await expect(src.rename(item.id, "final.txt", item.changeTag ?? undefined)).rejects.toBeInstanceOf(ChangedSinceReadError);
    expect(existsSync(join(root, "draft.txt"))).toBe(true);
  });
});

describe("localSource.rename, case only", () => {
  // On a case-insensitive disk (macOS default) the new name "exists" because it
  // is the same file; that must not count as taken.
  test("changing only the letter case renames the file, with no suffix", async () => {
    write("halvenor press release.txt", "x");
    const src = localSource(root);
    const [item] = (await src.listChanges(null)).items;
    await src.rename(item.id, "Halvenor Press Release.txt", item.changeTag ?? undefined);
    expect(readdirSync(root)).toEqual(["Halvenor Press Release.txt"]);
  });

  test("another file with the same name in a different case is still never overwritten", async () => {
    write("a.txt", "first");
    write("b.txt", "second");
    const src = localSource(root);
    const items = (await src.listChanges(null)).items;
    const b = items.find((i) => i.name === "b.txt")!;
    await src.rename(b.id, "A.txt").catch((e) => expect(e).toBeInstanceOf(NameTakenError));
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("first");
  });
});

describe("localSource: links swapped in after the walk", () => {
  test("a read refuses a file that became a link to something outside", async () => {
    const { openWalked, SwappedError } = await import("../src/sources/local");
    const outside = mkdtempSync(join(tmpdir(), "tidy-outside-"));
    writeFileSync(join(outside, "secret.txt"), "not yours");
    write("a.txt", "mine");
    const s = statSync(join(root, "a.txt"));
    const walked = { path: join(root, "a.txt"), ino: String(s.ino), dev: s.dev };
    unlinkSync(walked.path);
    symlinkSync(join(outside, "secret.txt"), walked.path);
    await expect(openWalked(walked)).rejects.toBeInstanceOf(SwappedError);
  });

  test("a read refuses a subfolder swapped for a link, even to a file with the same name", async () => {
    const { openWalked, SwappedError } = await import("../src/sources/local");
    const outside = mkdtempSync(join(tmpdir(), "tidy-outside-"));
    writeFileSync(join(outside, "b.md"), "not yours");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "b.md"), "mine");
    const s = statSync(join(root, "sub", "b.md"));
    const walked = { path: join(root, "sub", "b.md"), ino: String(s.ino), dev: s.dev };
    renameSync(join(root, "sub"), join(root, "moved"));
    symlinkSync(outside, join(root, "sub"));
    await expect(openWalked(walked)).rejects.toBeInstanceOf(SwappedError);
  });

  test("a folder that resolves outside the root is refused", async () => {
    const { assertInside, SwappedError } = await import("../src/sources/local");
    const outside = mkdtempSync(join(tmpdir(), "tidy-outside-"));
    symlinkSync(outside, join(root, "sub"));
    const real = realpathSync(root);
    await expect(assertInside(real, join(root, "sub"))).rejects.toBeInstanceOf(SwappedError);
    await expect(assertInside(real, root)).resolves.toBeUndefined();
  });

  test("symlinked files and folders are never listed", async () => {
    const outside = mkdtempSync(join(tmpdir(), "tidy-outside-"));
    writeFileSync(join(outside, "secret.txt"), "not yours");
    symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
    symlinkSync(outside, join(root, "linkdir"));
    write("a.txt", "mine");
    const { items } = await localSource(root).listChanges(null);
    expect(items.map((i) => i.name)).toEqual(["a.txt"]);
  });
});

describe("localSource: a subfolder swapped for a link during the scan", () => {
  // The swap happens after the parent folder is listed and before the scan
  // enters the subfolder: the gap an attacker with write access would race.
  function setup() {
    const outside = mkdtempSync(join(tmpdir(), "tidy-outside-"));
    writeFileSync(join(outside, "secret.txt"), "not yours");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "mine.txt"), "mine");
    let swapped = false;
    const walkHook = (dir: string) => {
      if (swapped || dir !== root) return;
      swapped = true;
      renameSync(join(root, "sub"), join(root, "old-sub"));
      symlinkSync(outside, join(root, "sub"));
    };
    return { walkHook };
  }

  for (const [label, byHandle] of [["by handle (Linux)", true], ["by path (elsewhere)", false]] as const) {
    test.skipIf(byHandle && process.platform !== "linux")(`${label}: nothing outside the root is listed or read`, async () => {
      const { walkHook } = setup();
      const src = localSource(root, { walkHook, byHandle });
      const { items } = await src.listChanges(null);
      expect(items.map((i) => i.name)).not.toContain("secret.txt");
      for (const i of items) expect(new TextDecoder().decode(await src.download(i.id))).not.toBe("not yours");
    });
  }

  test.skipIf(process.platform !== "linux")("by handle: a rename lands in the real folder, never through a link", async () => {
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "draft.txt"), "mine");
    const src = localSource(root, { byHandle: true });
    const [item] = (await src.listChanges(null)).items;
    await src.rename(item.id, "final.txt", item.changeTag ?? undefined);
    expect(readdirSync(join(root, "sub"))).toEqual(["final.txt"]);
  });
});

describe("localSource without the handle-based walk (macOS, Windows)", () => {
  // Pretend the handle-based walk is missing, as it is off Linux.
  function ordinaryFolder() {
    const dir = mkdtempSync(join(tmpdir(), "tidy-ordinary-"));
    writeFileSync(join(dir, "draft.txt"), "mine");
    return { dir, ino: String(statSync(join(dir, "draft.txt")).ino) };
  }

  test("an ordinary folder is refused before anything in it is listed, read or renamed", async () => {
    const { dir, ino } = ordinaryFolder();
    let listed = false;
    const src = localSource(dir, { byHandle: false, walkHook: () => { listed = true; } });
    await expect(src.listChanges(null)).rejects.toBeInstanceOf(LocalFolderUnsupportedError);
    await expect(src.getItem(ino)).rejects.toBeInstanceOf(LocalFolderUnsupportedError);
    await expect(src.download(ino)).rejects.toBeInstanceOf(LocalFolderUnsupportedError);
    await expect(src.rename(ino, "final.txt")).rejects.toBeInstanceOf(LocalFolderUnsupportedError);
    expect(listed).toBe(false);
    expect(readdirSync(dir)).toEqual(["draft.txt"]);
  });

  test("locking a folder down by hand does not make it private: only folders Tidy made count", async () => {
    const { dir } = ordinaryFolder();
    chmodSync(dir, 0o700);
    await expect(localSource(dir, { byHandle: false }).listChanges(null)).rejects.toBeInstanceOf(LocalFolderUnsupportedError);
  });

  test("Tidy's own private working folder still works, so the try-it samples and the lab run on a Mac", async () => {
    mkdirSync(join(root, "library"));
    writeFileSync(join(root, "library", "draft.txt"), "mine");
    const src = localSource(join(root, "library"), { byHandle: false });
    const [item] = (await src.listChanges(null)).items;
    expect(new TextDecoder().decode(await src.download(item.id))).toBe("mine");
    await src.rename(item.id, "final.txt", item.changeTag ?? undefined);
    expect(readdirSync(join(root, "library"))).toEqual(["final.txt"]);
  });

  test("a private folder opened up to others is refused again", async () => {
    write("draft.txt", "mine");
    chmodSync(root, 0o755);
    await expect(localSource(root, { byHandle: false }).listChanges(null)).rejects.toBeInstanceOf(LocalFolderUnsupportedError);
  });
});
