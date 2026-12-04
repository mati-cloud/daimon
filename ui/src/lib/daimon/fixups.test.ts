import { test, expect } from "bun:test";
import { suggestFixes } from "./fixups";

test("ok exit → no fixes", () => {
  expect(suggestFixes("ls", 0, "")).toEqual([]);
});

test("command not found → install hint", () => {
  const f = suggestFixes("rg foo", 127, "zsh: command not found: rg");
  expect(f.length).toBe(1);
  expect(f[0]!.command).toMatch(/install rg$/);
});

test("permission denied → sudo, not doubled when already sudo", () => {
  expect(suggestFixes("apt update", 100, "Permission denied")[0]!.command).toBe("sudo apt update");
  expect(suggestFixes("sudo apt update", 100, "Permission denied")).toEqual([]);
});

test("git no upstream → push -u", () => {
  const f = suggestFixes("git push", 128, "fatal: The current branch x has no upstream branch");
  expect(f[0]!.command).toBe("git push -u origin HEAD");
});

test("docker daemon down → start it", () => {
  const f = suggestFixes("docker ps", 1, "Cannot connect to the Docker daemon");
  expect(f.length).toBe(1);
});
