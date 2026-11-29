import { expect, test, afterEach, mock } from "bun:test";
import { render, cleanup, screen, fireEvent, waitFor } from "@testing-library/react";

// Stub only shell.completeNative; spread the rest of the rpc module so its other exports
// (perf, shell helpers, …) stay intact. The real client-side completion logic then runs
// unmocked, and nothing else in the registry is shadowed.
// Raw engine rows: { text, kind } → complete.ts maps them to Suggestions.
const realRpc = await import("@/lib/daimon/rpc");
mock.module("@/lib/daimon/rpc", () => ({
  ...realRpc,
  shell: {
    ...realRpc.shell,
    completeNative: async (buffer: string) => {
      if (buffer === "cd projects") return [{ text: "projects/", kind: "dir" }];
      if (buffer === "cd projects/") return [{ text: "projects/.hidden/", kind: "dir" }, { text: "projects/sub/", kind: "dir" }];
      return [];
    },
  },
}));

const { Composer } = await import("./Composer");

afterEach(cleanup);

// Shell-like: first Tab on a unique directory appends `/` and keeps the dropdown closed.
// The listing (incl. hidden entries) only opens on a second Tab. Regression guard for the
// acceptGhost unique-match branch.
test("Tab on a unique directory appends / without opening its listing", async () => {
  render(<Composer cwd={["home"]} ctx="t" history={[]} onSubmit={() => {}} />);
  const ta = screen.getByRole("textbox") as HTMLTextAreaElement;

  fireEvent.change(ta, { target: { value: "cd projects" } });
  // Let the 60ms completion effect populate items before Tab (keeps `visible` false at length 1).
  await waitFor(() => {});

  fireEvent.keyDown(ta, { key: "Tab" });

  await waitFor(() => expect(ta.value).toBe("cd projects/"));
  expect(screen.queryByText("projects/sub/")).toBeNull();
});

// Second Tab on the drilled-in buffer opens the listing (incl. hidden entries).
test("Second Tab on a directory opens its listing (incl. hidden)", async () => {
  render(<Composer cwd={["home"]} ctx="t" history={[]} onSubmit={() => {}} />);
  const ta = screen.getByRole("textbox") as HTMLTextAreaElement;

  fireEvent.change(ta, { target: { value: "cd projects" } });
  await waitFor(() => {});
  fireEvent.keyDown(ta, { key: "Tab" });
  await waitFor(() => expect(ta.value).toBe("cd projects/"));

  // Let the completion effect populate the `cd projects/` listing before the second Tab.
  await waitFor(() => {});
  fireEvent.keyDown(ta, { key: "Tab" });

  await waitFor(() => {
    expect(screen.getByText("projects/.hidden/")).toBeDefined();
    expect(screen.getByText("projects/sub/")).toBeDefined();
  });
});
