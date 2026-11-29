import { GlobalRegistrator } from "@happy-dom/global-registrator";

// A concrete origin (not about:blank) so modules that build URLs from import.meta.url
// or location at load time (e.g. lib/daimon/tuiTerminal.ts fontUrl) resolve instead of throwing.
GlobalRegistrator.register({ url: "http://localhost/" });

// vite replaces __HOME__ at build time (vite.config.ts `define`); bun test doesn't, so modules
// that read it at load time (lib/daimon/world.ts) would throw ReferenceError. Define it globally.
(globalThis as Record<string, unknown>).__HOME__ = process.env.HOME ?? "/";

