// Always-on secret redaction toggle (default ON): blurs secret-looking substrings in block
// output regardless of presentation mode, so an unplanned screenshare doesn't leak a token.
// Presentation mode is still a separate, stricter switch (no click-to-reveal).
import { useSyncExternalStore } from "react";

const KEY = "daimon-auto-redact";
const listeners = new Set<() => void>();
// Default on: opt out, not in — the safe default for a terminal people screenshare.
let on = (() => { try { return localStorage.getItem(KEY) !== "0"; } catch { return true; } })();

export function setAutoRedact(v: boolean) {
  on = v;
  try { localStorage.setItem(KEY, v ? "1" : "0"); } catch { /* ignore */ }
  listeners.forEach((l) => l());
}

export function useAutoRedact(): boolean {
  return useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    () => on,
  );
}
