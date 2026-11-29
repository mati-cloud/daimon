import { expect, test } from "bun:test";
import { renderScreen } from "./screen";

test("empty input returns empty string", () => {
  expect(renderScreen("")).toBe("");
});

test("plain text passes through unchanged", () => {
  expect(renderScreen("hello world")).toBe("hello world");
});

test("newline starts a new row but keeps the column (no implicit CR)", () => {
  // "a" leaves the cursor at col 1; LF does not reset the column, so "b" lands at col 1.
  expect(renderScreen("a\nb")).toBe("a\n b");
});

test("carriage return moves to column 0 and overwrites", () => {
  expect(renderScreen("abc\rX")).toBe("Xbc");
});

test("backspace moves cursor left one column", () => {
  expect(renderScreen("abc\bX")).toBe("abX");
});

test("backspace at column 0 stays at column 0", () => {
  expect(renderScreen("\bX")).toBe("X");
});

test("tab advances to next multiple of 8", () => {
  expect(renderScreen("ab\tc")).toBe("ab      c"); // cols 2 -> 8, 6 spaces between
});

test("other control characters are ignored", () => {
  expect(renderScreen("a\x07b")).toBe("ab");
});

test("auto-wrap pushes overflow to next row when cols set", () => {
  expect(renderScreen("abcd", 2)).toBe("ab\ncd");
});

test("no wrapping when cols is 0 (default)", () => {
  expect(renderScreen("abcd")).toBe("abcd");
});

test("SGR colour is emitted and reset at end of run", () => {
  expect(renderScreen("\x1b[31mred")).toBe("\x1b[0m\x1b[31mred\x1b[0m");
});

test("SGR reset clears active colour", () => {
  expect(renderScreen("\x1b[31ma\x1b[0mb")).toBe("\x1b[0m\x1b[31ma\x1b[0mb");
});

test("SGR sequences accumulate", () => {
  expect(renderScreen("\x1b[31m\x1b[1mx")).toBe("\x1b[0m\x1b[31m\x1b[1mx\x1b[0m");
});

test("cursor up (CUU) rewrites an earlier row", () => {
  // LF keeps the column, so "line2" is padded to col 5; CUU + CR then overwrites row 0.
  expect(renderScreen("line1\nline2\x1b[A\rXXXXX")).toBe("XXXXX\n     line2");
});

test("cursor down (CUD) creates rows", () => {
  expect(renderScreen("a\x1b[BX")).toBe("a\n X");
});

test("cursor forward (CUF) moves right", () => {
  expect(renderScreen("a\x1b[2CX")).toBe("a  X");
});

test("cursor back (CUB) moves left", () => {
  expect(renderScreen("abc\x1b[2DX")).toBe("aXc");
});

test("cursor next line (CNL) moves down to column 0", () => {
  expect(renderScreen("abc\x1b[EX")).toBe("abc\nX");
});

test("cursor previous line (CPL) moves up to column 0", () => {
  // l2 is padded to col 2 by the preserved column; CPL returns to row 0 col 0.
  expect(renderScreen("l1\nl2\x1b[FXX")).toBe("XX\n  l2");
});

test("cursor horizontal absolute (CHA) sets the column", () => {
  expect(renderScreen("abcde\x1b[3GX")).toBe("abXde");
});

test("backtick acts as CHA", () => {
  expect(renderScreen("abcde\x1b[3`X")).toBe("abXde");
});

test("line position absolute (VPA) sets the row, keeping the column", () => {
  // VPA changes only the row; the column (1) is preserved, so "X" lands at col 1.
  expect(renderScreen("a\x1b[2dX")).toBe("a\n X");
});

test("cursor position (CUP) sets row and column", () => {
  expect(renderScreen("\x1b[2;3HX")).toBe("\n  X");
});

test("f acts as CUP", () => {
  expect(renderScreen("\x1b[2;3fX")).toBe("\n  X");
});

test("erase in line to end (EL 0) truncates at cursor", () => {
  expect(renderScreen("abcde\x1b[3G\x1b[K")).toBe("ab");
});

test("erase in line to start (EL 1) blanks up to cursor", () => {
  expect(renderScreen("abcde\x1b[3G\x1b[1KZ")).toBe("  Zde");
});

test("erase whole line (EL 2) clears the row", () => {
  expect(renderScreen("abc\x1b[2KX")).toBe("   X");
});

test("erase in display to end (ED 0) drops rows below cursor", () => {
  expect(renderScreen("l1\nl2\nl3\x1b[A\r\x1b[J")).toBe("l1");
});

test("erase in display to start (ED 1) blanks earlier rows and cells up to the cursor", () => {
  // Row 0 is emptied; on the cursor row, cells up to the cursor column become spaces.
  expect(renderScreen("l1\nl2\x1b[G\x1b[1JX")).toBe("\nX l2");
});

test("erase whole display (ED 2) clears everything", () => {
  expect(renderScreen("l1\nl2\x1b[2JX")).toBe("X");
});

test("private-marker CSI sequences are dropped", () => {
  expect(renderScreen("\x1b[>4ma")).toBe("a");
});

test("OSC sequences are dropped", () => {
  expect(renderScreen("\x1b]0;title\x07a")).toBe("a");
});

test("unknown 2-byte escape consumes only ESC + one char", () => {
  // The regex matches ESC plus one non-intermediate byte, so "(" is dropped but "B" prints.
  expect(renderScreen("\x1b(Ba")).toBe("Ba");
});

test("trailing blank rows are trimmed", () => {
  expect(renderScreen("a\n\n")).toBe("a");
});

test("trailing coloured spaces survive the blank-row trim", () => {
  // The preserved column pads col 0 with a plain space; the coloured space at col 1 keeps the row.
  expect(renderScreen("a\n\x1b[41m ")).toBe("a\n \x1b[0m\x1b[41m \x1b[0m");
});

test("surrogate pair stays together as one cell", () => {
  expect(renderScreen("a\u{1F600}b")).toBe("a\u{1F600}b");
});

test("gap before a positioned cell is padded with spaces", () => {
  expect(renderScreen("\x1b[5GX")).toBe("    X");
});
