import { expect, test } from "bun:test";
import { normalizeTerminal, parseOutput, OutputStream } from "./parse";

// Queries and mode resets a full-screen program prints around its session (Claude Code:
// XTVERSION, DA1, modifyOtherKeys reset, kitty keyboard pop) must not show as text.
test("private-marker CSI sequences are stripped, colours kept", () => {
  const html = JSON.stringify(parseOutput("\x1b[>0q\x1b[c\x1b[>4m\x1b[<u\x1b[31mred\x1b[0m done\n", "claude"));
  expect(html).not.toContain("\\u001b");
  expect(html).toContain("color:#ff3b30");
  expect(normalizeTerminal("a\x1b[>4m\x1b[Kb\r")).not.toContain("\x1b[>");
});

// Multi-line progress region redrawn in place via cursor-up (charmbracelet/lipgloss, docker
// pull, cargo) must collapse to the final frame, not pile every frame's lines up.
test("cursor-up multi-line redraw collapses to the final frame", () => {
  // Three frames of a 2-line bar; each later frame moves up 2 lines (\x1b[2A) and repaints.
  // Each line clears first (\r\x1b[K) then writes — how cursor-addressed UIs redraw.
  const frame = (pct: string) => `\r\x1b[Kbar ${pct}\n\r\x1b[Kbar ${pct}\n`;
  const raw = frame("10%") + "\x1b[2A" + frame("50%") + "\x1b[2A" + frame("99%");
  const lines = normalizeTerminal(raw).split("\n").filter((l) => l.trim());
  expect(lines).toEqual(["bar 99%", "bar 99%"]);
});




