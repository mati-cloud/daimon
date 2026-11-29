import { expect, test } from "bun:test";
import { settle } from "./rpc";

/** Run settle against a real promise and report how it resolved/rejected. */
function run(ok: boolean, data: unknown) {
  let resolved: unknown, rejected: Error | undefined;
  const p = new Promise((resolve, reject) => settle({ resolve, reject }, ok, data))
    .then((v) => { resolved = v; })
    .catch((e: Error) => { rejected = e; });
  return p.then(() => ({ resolved, rejected }));
}

test("ok:true with null data resolves null — not 'unreachable'", async () => {
  const { resolved, rejected } = await run(true, null);
  expect(rejected).toBeUndefined();
  expect(resolved).toBeNull();
});

test("ok:true passes the payload through", async () => {
  const { resolved } = await run(true, { branch: "main" });
  expect(resolved).toEqual({ branch: "main" });
});

test("ok:false with no payload rejects 'daemon unreachable'", async () => {
  const { rejected } = await run(false, null);
  expect(rejected?.message).toBe("daemon unreachable");
});

test("ok:false with an error string rejects that error", async () => {
  const { rejected } = await run(false, { error: "no such ref" });
  expect(rejected?.message).toBe("no such ref");
});

test("ok:false with a non-error payload stringifies it", async () => {
  const { rejected } = await run(false, "boom");
  expect(rejected?.message).toBe("boom");
});
