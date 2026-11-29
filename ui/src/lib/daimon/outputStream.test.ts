import { expect, test } from "bun:test";
import { OutputStream } from "./parse";

// Characterization tests for the OutputStream streaming engine (parse.ts) — the parse
// worker's turn-raw-output-into-Out[] class, driven by parseWorker.ts (open → push → snap
// → final). These lock in current behavior; source is truth.
//
// Production call order (parseWorker.ts): new OutputStream(input); push(chunk)…;
// snapshot(buf, live); final(buf). We mirror that.

test("empty output → no blocks", () => {
  const s = new OutputStream("echo");
  expect(s.final("")).toEqual([]);
  expect(s.snapshot("")).toEqual([]);
});

test("single line → one lines block", () => {
  const raw = "hello world\n";
  const s = new OutputStream("echo hi");
  s.push(raw);
  expect(s.final(raw)).toEqual([{ kind: "lines", lines: ["hello world"] }]);
});

test("multi-line plain text → one lines block with each line", () => {
  const raw = "line one\nline two\nline three\n";
  const s = new OutputStream("cmd");
  s.push(raw);
  expect(s.final(raw)).toEqual([{ kind: "lines", lines: ["line one", "line two", "line three"] }]);
});

test("streaming split across push() calls == single push (final identical)", () => {
  const raw = "alpha\nbeta\ngamma\n";

  const batch = new OutputStream("cmd");
  batch.push(raw);
  const batchOut = batch.final(raw);

  const split = new OutputStream("cmd");
  for (const chunk of ["al", "pha\nbe", "ta\n", "gam", "ma\n"]) split.push(chunk);
  const splitOut = split.final(raw);

  expect(splitOut).toEqual(batchOut);
  expect(splitOut).toEqual([{ kind: "lines", lines: ["alpha", "beta", "gamma"] }]);
});

test("ANSI colour → ansi/html block (not plain lines)", () => {
  const raw = "\x1b[31mred\x1b[0m line\n";
  const s = new OutputStream("cmd");
  s.push(raw);
  const out = s.final(raw);
  expect(out.length).toBe(1);
  expect(out[0]!.kind).toBe("ansi");
  // red → #ff3b30 span, escape codes stripped from the html.
  expect((out[0] as { html: string }).html).toBe('<span style="color:#ff3b30;">red</span> line');
});

test("prepare() returns false when there is nothing to convert ahead", () => {
  // Plain (no colour) output: no lazy html work is ever queued.
  const s = new OutputStream("cmd");
  s.push("plain\n");
  expect(s.prepare(2000)).toBe(false);

  // Short coloured output stays under the lazy threshold too → still nothing to prepare.
  const c = new OutputStream("cmd");
  c.push("\x1b[32mgreen\x1b[0m\n");
  expect(c.prepare(2000)).toBe(false);
});
