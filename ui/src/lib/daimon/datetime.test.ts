import { test, expect } from "bun:test";
import { fmtDateTime, fmtTime } from "./datetime";

const TS = Date.UTC(2026, 10, 27, 9, 43); // Nov 27 2026 09:43 UTC

test("fmtDateTime has date, time, and @ timezone", () => {
  const s = fmtDateTime(TS);
  expect(s).toMatch(/^\w{3} \d{1,2}, 2026 at \d{1,2}:\d{2} (AM|PM) @ .+$/);
});

test("fmtTime is the time portion with @ timezone, no date", () => {
  const s = fmtTime(TS);
  expect(s).toMatch(/^\d{1,2}:\d{2} (AM|PM) @ .+$/);
  expect(fmtDateTime(TS)).toContain(s); // fmtDateTime embeds fmtTime verbatim
});

test("zero timestamp is a sentinel, not epoch", () => {
  expect(fmtDateTime(0)).toBe("unknown");
  expect(fmtTime(0)).toBe("");
});
