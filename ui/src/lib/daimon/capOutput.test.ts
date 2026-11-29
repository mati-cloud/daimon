import { expect, test } from "bun:test";
import { capOutput } from "./parse";
import type { Out } from "./parse";

const KEEP_HEAD = 1_000;
const KEEP_TAIL = 50_000;
const CAP = KEEP_HEAD + KEEP_TAIL;

const linesOut = (lines: string[]): Out => ({ kind: "lines", lines });

test("capOutput leaves output at or under the cap untouched", () => {
  const o = linesOut(Array.from({ length: CAP }, (_, i) => `line ${i}`));
  expect(capOutput([o])).toEqual([o]);
});

test("capOutput trims a 'lines' block to head + marker + tail", () => {
  const n = 5; // over cap by 5
  const src = Array.from({ length: CAP + n }, (_, i) => `line ${i}`);
  const [out] = capOutput([linesOut(src)]) as [{ kind: "lines"; lines: string[] }];

  expect(out.lines.length).toBe(CAP + 1); // head + 1 marker + tail
  // first KEEP_HEAD and last KEEP_TAIL survive verbatim, in order
  expect(out.lines[0]).toBe("line 0");
  expect(out.lines[KEEP_HEAD - 1]).toBe(`line ${KEEP_HEAD - 1}`);
  expect(out.lines[KEEP_HEAD + 1]).toBe(`line ${KEEP_HEAD + n}`); // first tail line = src[(CAP+n)-KEEP_TAIL] = src[KEEP_HEAD+n]
  expect(out.lines[out.lines.length - 1]).toBe(`line ${CAP + n - 1}`);
  // the single marker names how many were dropped
  expect(out.lines[KEEP_HEAD]).toContain("lines omitted");
  expect(out.lines[KEEP_HEAD]).toContain(n.toLocaleString("en-US"));
});

test("capOutput passes non-text kinds through", () => {
  const other = { kind: "ls", entries: [] } as unknown as Out;
  expect(capOutput([other])).toEqual([other]);
});
