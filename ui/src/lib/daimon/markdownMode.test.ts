import { expect, test } from "bun:test";
import { isMarkdownPath } from "./markdownMode";

test("recognises markdown extensions, case-insensitive", () => {
  for (const p of ["README.md", "doc.markdown", "a.mdx", "b.mdown", "c.mkd", "X.MD"]) {
    expect(isMarkdownPath(p)).toBe(true);
  }
});

test("rejects non-markdown and extension-only-in-the-middle", () => {
  for (const p of ["main.rs", "notes.txt", "md", "a.md.bak", "mdfile", ""]) {
    expect(isMarkdownPath(p)).toBe(false);
  }
});
