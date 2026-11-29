import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";

// happy-dom lacks a few browser APIs the route touches on mount.
const g = globalThis as unknown as {
  ResizeObserver?: unknown;
  matchMedia?: unknown;
};
g.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
g.matchMedia ??= () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
});
HTMLElement.prototype.scrollIntoView ??= () => {};

// The route drives everything through the rpc `shell` client; in a test there is no daemon.
// Stub every method to resolve a benign default so mount completes without a socket.
const realRpc = await import("@/lib/daimon/rpc");
const shellStub = new Proxy(
  {},
  {
    get: (_t, key) => {
      if (key === "historyList") return async () => [];
      if (key === "prefGet") return async () => null;
      // Event subscriptions return an unsubscribe fn; everything else resolves null.
      if (typeof key === "string" && key.startsWith("on")) return () => () => {};
      return async () => null;
    },
  },
);
mock.module("@/lib/daimon/rpc", () => ({ ...realRpc, shell: shellStub }));

const { Daimon } = await import("./index");

afterEach(cleanup);

// Regression guard for the render loop: an effect/ref that setState on every render throws
// "Maximum update depth exceeded". Rendering the whole route asserts it mounts once, cleanly.
test("the route mounts without a render loop", () => {
  const errors: unknown[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => errors.push(a);
  try {
    const { container } = render(<Daimon />);
    expect(container.querySelector("[data-split-root]")).not.toBeNull();
  } finally {
    console.error = orig;
  }
  const loop = errors.find((e) => String(e).includes("Maximum update depth"));
  expect(loop).toBeUndefined();
});
