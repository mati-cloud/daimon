import { GlobalRegistrator } from "@happy-dom/global-registrator";

// A concrete origin (not about:blank) so modules that build URLs from import.meta.url
// or location at load time (e.g. lib/daimon/tuiTerminal.ts fontUrl) resolve instead of throwing.
GlobalRegistrator.register({ url: "http://localhost/" });
