import { expect, test } from "bun:test";
import { classify } from "./Minimap";
import type { Block } from "@/lib/daimon/shell";

const base = (over: Partial<Block>): Block => ({
  id: "x",
  input: "echo",
  cwd: ["~"],
  ctx: "default",
  at: "",
  ms: 0,
  code: 0,
  out: [],
  ...over,
});
const NONE = new Set<string>();

test("ordinary block → no mark", () => {
  expect(classify(base({}), NONE)).toBeNull();
});

test("priority: pinned beats failed", () => {
  const b = base({ id: "p", code: 1 });
  expect(classify(b, new Set(["p"]))?.kind).toBe("pinned");
});

test("failed beats slow", () => {
  expect(classify(base({ code: 1, ms: 99999 }), NONE)?.kind).toBe("failed");
});

test("slow beats error-tone", () => {
  const b = base({ ms: 20000, out: [{ kind: "lines", lines: ["oops"], tone: "bad" }] });
  expect(classify(b, NONE)?.kind).toBe("slow");
});

test("error-tone beats image", () => {
  const b = base({
    out: [
      { kind: "lines", lines: ["boom"], tone: "bad" },
      { kind: "image", src: "data:..." },
    ],
  });
  expect(classify(b, NONE)?.kind).toBe("error");
});

test("image beats link", () => {
  const b = base({
    out: [
      { kind: "image", src: "data:..." },
      { kind: "lines", lines: ["https://x.com"] },
    ],
  });
  expect(classify(b, NONE)?.kind).toBe("image");
});

test("link detected in lines and in ansi href", () => {
  expect(classify(base({ out: [{ kind: "lines", lines: ["see https://x.com"] }] }), NONE)?.kind).toBe("link");
  expect(classify(base({ out: [{ kind: "ansi", html: '<a href="x">x</a>' }] }), NONE)?.kind).toBe("link");
});

test("pending non-zero code is not failed (still running)", () => {
  expect(classify(base({ pending: true, code: 1 }), NONE)).toBeNull();
});
