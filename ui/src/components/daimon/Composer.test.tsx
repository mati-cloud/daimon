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

// Tab on a fully-typed unique directory appends `/` and drills into its listing — the native
// engine includes hidden entries. Regression guard for the acceptGhost dir-drill-in branch.
test("Tab on a unique directory appends / and opens its listing (incl. hidden)", async () => {
  render(<Composer cwd={["home"]} ctx="t" history={[]} onSubmit={() => {}} />);
  const ta = screen.getByRole("textbox") as HTMLTextAreaElement;

  fireEvent.change(ta, { target: { value: "cd projects" } });
  // Let the 60ms completion effect populate items before Tab (keeps `visible` false at length 1).
  await waitFor(() => {});

  fireEvent.keyDown(ta, { key: "Tab" });

  await waitFor(() => expect(ta.value).toBe("cd projects/"));
  await waitFor(() => {
    expect(screen.getByText("projects/.hidden/")).toBeDefined();
    expect(screen.getByText("projects/sub/")).toBeDefined();
  });
});
