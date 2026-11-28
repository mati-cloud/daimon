import { expect, test, afterEach } from "bun:test";
import { render, cleanup, screen } from "@testing-library/react";
import { PowerlineStatus } from "./PowerlineStatus";

afterEach(cleanup);

test("renders nothing meaningful when no branch and not pending", () => {
  const { container } = render(
    <PowerlineStatus
      gitBranch={null}
      gitDirty={false}
      gitAhead={0}
      gitBehind={0}
      gitAdded={0}
      gitRemoved={0}
    />,
  );
  // StatusItemSlot is always present; no git segment, no pending skeleton.
  expect(container.textContent).toBe("");
});

test("shows branch name when present", () => {
  render(
    <PowerlineStatus
      gitBranch="main"
      gitDirty={false}
      gitAhead={0}
      gitBehind={0}
      gitAdded={0}
      gitRemoved={0}
    />,
  );
  expect(screen.getByText("main")).toBeDefined();
});

test("shows ahead/behind counts and diff stats when dirty", () => {
  render(
    <PowerlineStatus
      gitBranch="feat"
      gitDirty={true}
      gitAhead={2}
      gitBehind={1}
      gitAdded={5}
      gitRemoved={3}
    />,
  );
  expect(screen.getByText("+5")).toBeDefined();
  expect(screen.getByText("−3")).toBeDefined();
  expect(screen.getByText("↑2")).toBeDefined();
  expect(screen.getByText("↓1")).toBeDefined();
});
