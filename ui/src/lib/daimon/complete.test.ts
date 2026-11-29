import { expect, test, mock } from "bun:test";

// completeNative calls shell.completeNative (RPC); stub just that (spread the rest of the rpc
// module so its other exports stay intact) so the test exercises only the client-side
// history-injection logic.
const realRpc = await import("./rpc");
mock.module("./rpc", () => ({ ...realRpc, shell: { ...realRpc.shell, completeNative: async () => [] } }));

const { completeNative } = await import("./complete");

// cd/pushd must not get full-line history ghosts: those ignore the cwd and surface dirs from
// unrelated paths. Other commands keep their full-line history.
test("full-line history is suppressed for cd/pushd, kept for other commands", async () => {
  const history = ["cd projects/daimon", "git push origin main"];

  const cdRes = await completeNative("cd pro", "/somewhere/else", history, []);
  expect(cdRes.items.some((i) => i.kind === "history")).toBe(false);

  const gitRes = await completeNative("git pu", "/anywhere", history, []);
  expect(gitRes.items.some((i) => i.kind === "history" && i.value === "git push origin main")).toBe(true);
});
