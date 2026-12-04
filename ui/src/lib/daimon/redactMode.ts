// Always-on secret redaction toggle (default ON): blurs secret-looking substrings in block
// output regardless of presentation mode, so an unplanned screenshare doesn't leak a token.
// The same switch tells the daemon whether to scrub secrets from history before writing to disk
// (pref "redact_history"). Presentation mode is still a separate, stricter switch (no reveal).
import { useSyncExternalStore } from "react";
import { shell } from "./rpc";

const KEY = "daimon-auto-redact";
const listeners = new Set<() => void>();
// Default on: opt out, not in — the safe default for a terminal people screenshare.
let on = (() => { try { return localStorage.getItem(KEY) !== "0"; } catch { return true; } })();

export function setAutoRedact(v: boolean) {
  on = v;
  try { localStorage.setItem(KEY, v ? "1" : "0"); } catch { /* ignore */ }
  // Mirror to the daemon so history is scrubbed on disk too (not just hidden in the UI).
  void shell.prefSet("redact_history", v ? "1" : "0");
  listeners.forEach((l) => l());
}

export function useAutoRedact(): boolean {
  return useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    () => on,
  );
}
