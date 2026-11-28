import { expect, test } from "bun:test";
import { splitCombo } from "./Kbd";

// splitCombo tokenizes a combo string into per-key labels. Mac vs non-mac mapping is
// frozen at import (navigator.platform in happy-dom is not "Mac"), so modifier glyphs
// map to their word labels here.
const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

test("splits a modifier+letter combo into separate keycaps", () => {
  expect(splitCombo("⌘⇧D")).toEqual(mac ? ["⌘", "⇧", "D"] : ["Ctrl", "Shift", "D"]);
});

test("letters are upper-cased", () => {
  expect(splitCombo("k")).toEqual(["K"]);
});

test("named keys survive as whole tokens", () => {
  expect(splitCombo("Tab")).toEqual(["TAB"]);
  expect(splitCombo("Enter")).toEqual(mac ? ["↵"] : ["Enter"]);
});

test("arrows are single tokens", () => {
  expect(splitCombo("↑")).toEqual(["↑"]);
});
