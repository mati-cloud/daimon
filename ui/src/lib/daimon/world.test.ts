import { expect, test } from "bun:test";
import { ROOT, resolve, listDir, tildify, displayPath, HOME, HOME_SEGS } from "./world";

// resolve: tree walk returns the node at a path, or null on any miss.
test("resolve returns ROOT for the empty path", () => {
  expect(resolve([])).toBe(ROOT);
});

test("resolve hits a nested dir and a file", () => {
  const dir = resolve(["home", "daimon", "clusters"]);
  expect(dir?.type).toBe("dir");
  const file = resolve(["home", "daimon", "clusters", "prod.yaml"]);
  expect(file).toEqual({ type: "file", size: 3120 });
});

test("resolve misses a bad key", () => {
  expect(resolve(["home", "nope"])).toBeNull();
});

test("resolve descending into a file returns null", () => {
  expect(resolve(["home", "daimon", "README.md", "anything"])).toBeNull();
});

// listDir: entries for a dir (dirs-first, then name-sorted); [] for file or miss.
test("listDir sorts dirs before files, then alphabetically", () => {
  const entries = listDir(["home", "daimon"]);
  expect(entries.map((e) => e.name)).toEqual([
    ".config",
    ".kube",
    "clusters",
    "manifests",
    "notes",
    "README.md",
  ]);
});

test("listDir on a file is empty", () => {
  expect(listDir(["home", "daimon", "README.md"])).toEqual([]);
});

test("listDir on a missing path is empty", () => {
  expect(listDir(["home", "nope"])).toEqual([]);
});

// tildify: HOME (exact or as prefix) collapses to ~; otherwise unchanged.
test("tildify collapses exact HOME to ~", () => {
  expect(tildify(HOME)).toBe("~");
});

test("tildify rewrites a HOME-prefixed path", () => {
  expect(tildify(HOME + "/projects/x")).toBe("~/projects/x");
});

test("tildify leaves a non-HOME path alone", () => {
  expect(tildify("/etc/hosts")).toBe("/etc/hosts");
});

// displayPath: segments → string, HOME prefix tilded.
test("displayPath tildes a HOME-rooted path", () => {
  expect(displayPath(HOME_SEGS)).toBe("~");
  expect(displayPath([...HOME_SEGS, "projects"])).toBe("~/projects");
});

test("displayPath prints a non-HOME path absolute", () => {
  expect(displayPath(["etc", "hosts"])).toBe("/etc/hosts");
});
