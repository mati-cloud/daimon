import { expect, test } from "bun:test";
import {
  parseCombo,
  matchesCombo,
  getEffectiveCombo,
  setOverride,
  getShortcuts,
  hasAnyConflict,
} from "./keymaps";

// ── parseCombo ────────────────────────────────────────────────────────────────

test("parseCombo: empty / modifier-only is null", () => {
  expect(parseCombo("")).toBeNull();
  expect(parseCombo("⌘⇧")).toBeNull();
});

test("parseCombo: symbol form", () => {
  expect(parseCombo("⌘T")).toEqual({ mod: true, shift: false, alt: false, key: "t" });
  expect(parseCombo("⌘⇧ V")).toEqual({ mod: true, shift: true, alt: false, key: "v" });
});

test("parseCombo: textual form normalises to the same thing", () => {
  expect(parseCombo("Ctrl+C")).toEqual({ mod: true, shift: false, alt: false, key: "c" });
  expect(parseCombo("Alt+Shift+X")).toEqual({ mod: false, shift: true, alt: true, key: "x" });
});

test("parseCombo: ⌃ and ⌘ both mean mod", () => {
  expect(parseCombo("⌃C")?.mod).toBe(true);
  expect(parseCombo("⌘C")?.mod).toBe(true);
});

// ── matchesCombo ──────────────────────────────────────────────────────────────

const ev = (o: Partial<KeyboardEvent>) =>
  ({ metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, key: "", ...o }) as KeyboardEvent;

test("matchesCombo: null combo never matches", () => {
  expect(matchesCombo(ev({ key: "a" }), null)).toBe(false);
});

test("matchesCombo: meta and ctrl both satisfy mod", () => {
  const c = parseCombo("⌘T");
  expect(matchesCombo(ev({ metaKey: true, key: "t" }), c)).toBe(true);
  expect(matchesCombo(ev({ ctrlKey: true, key: "t" }), c)).toBe(true);
});

test("matchesCombo: missing modifier fails", () => {
  const c = parseCombo("⌘T");
  expect(matchesCombo(ev({ key: "t" }), c)).toBe(false);
});

test("matchesCombo: extra shift fails a non-shift combo", () => {
  const c = parseCombo("⌘T");
  expect(matchesCombo(ev({ metaKey: true, shiftKey: true, key: "t" }), c)).toBe(false);
});

test("matchesCombo: key compared case-insensitively", () => {
  const c = parseCombo("⌘T");
  expect(matchesCombo(ev({ metaKey: true, key: "T" }), c)).toBe(true);
});

// ── overrides + conflict (registry is populated at import) ────────────────────

test("getEffectiveCombo falls back to the registered default", () => {
  expect(getEffectiveCombo("new-session")).toBe("⌘T");
  expect(getEffectiveCombo("does-not-exist")).toBe("");
});

test("setOverride changes the effective combo, empty string clears it", () => {
  setOverride("new-session", "⌘N");
  expect(getEffectiveCombo("new-session")).toBe("⌘N");
  const s = getShortcuts().find((x) => x.id === "new-session")!;
  expect(s.overridden).toBe(true);
  setOverride("new-session", ""); // clear
  expect(getEffectiveCombo("new-session")).toBe("⌘T");
  expect(getShortcuts().find((x) => x.id === "new-session")!.overridden).toBe(false);
});

test("setting a combo equal to the default is treated as no override", () => {
  setOverride("new-session", "⌘T");
  expect(getShortcuts().find((x) => x.id === "new-session")!.overridden).toBe(false);
});

test("a pending duplicate combo surfaces as a conflict on both ids", () => {
  // search defaults to ⌘F; point new-session at ⌘F too, via the pending args.
  const s = getShortcuts("new-session", "⌘F");
  expect(s.find((x) => x.id === "new-session")!.conflict).toBe(true);
  expect(s.find((x) => x.id === "search")!.conflict).toBe(true);
  // Not committed, so the global check is still clean.
  expect(hasAnyConflict()).toBe(false);
});
