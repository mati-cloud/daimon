import { expect, test } from "bun:test";
import { previewUrls } from "./linkPreview";

test("no URLs yields nothing", () => {
  expect(previewUrls("just some plain text")).toEqual([]);
});

test("extracts http(s) URLs in order of appearance", () => {
  expect(previewUrls("see http://a.com then https://b.com")).toEqual([
    "http://a.com",
    "https://b.com",
  ]);
});

test("strips trailing punctuation", () => {
  expect(previewUrls("go to https://example.com, now.")).toEqual(["https://example.com"]);
  expect(previewUrls("(https://example.com)")).toEqual(["https://example.com"]);
});

test("skips image URLs", () => {
  expect(previewUrls("https://x.com/a.png and https://x.com/page")).toEqual([
    "https://x.com/page",
  ]);
  expect(previewUrls("https://x.com/a.jpg?v=2")).toEqual([]);
});

test("dedupes repeats", () => {
  expect(previewUrls("https://a.com https://a.com https://a.com")).toEqual(["https://a.com"]);
});

test("caps at 3 distinct URLs", () => {
  expect(previewUrls("https://a.com https://b.com https://c.com https://d.com").length).toBe(3);
});
