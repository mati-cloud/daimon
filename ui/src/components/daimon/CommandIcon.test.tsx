import { expect, test, afterEach } from "bun:test";
import { render, cleanup } from "@testing-library/react";
import { CommandIcon } from "./CommandIcon";

afterEach(cleanup);

test("renders the fallback when the command is unrecognised", () => {
  const { container } = render(<CommandIcon cmd="zzz-not-a-tool" fallback={<span>fb</span>} />);
  expect(container.textContent).toBe("fb");
});

test("renders the fallback when cmd is undefined", () => {
  const { container } = render(<CommandIcon cmd={undefined} fallback={<span>fb</span>} />);
  expect(container.textContent).toBe("fb");
});

test("renders a branded logo img for a known tool", () => {
  const { container } = render(<CommandIcon cmd="git status" fallback={<span>fb</span>} />);
  const img = container.querySelector("img");
  expect(img).not.toBeNull();
  expect(img?.getAttribute("alt")).toBe("git");
});
