// Suggested fixes for a failed command, derived from its text, exit code and output.
// Pure and rule-based (no network, no LLM): daimon knows the command, its exit code and its
// stderr per block, so common recoverable failures get a one-click next command.

export type Fix = { label: string; command: string };

const platform = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform) ? "mac" : "linux";

/** The binary name a shell line invokes (first word, env-var prefixes skipped), or "". */
function binary(input: string): string {
  for (const tok of input.trim().split(/\s+/)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue; // VAR=val prefix
    return tok;
  }
  return "";
}

/** How to install a missing binary on this platform (best-effort; package name often == binary). */
function installHint(bin: string): Fix | null {
  if (!bin || /[/\\]/.test(bin)) return null;
  return platform === "mac"
    ? { label: `brew install ${bin}`, command: `brew install ${bin}` }
    : { label: `apt install ${bin}`, command: `sudo apt install ${bin}` };
}

/**
 * Up to a few suggested next commands for a failed block. Empty when nothing matches —
 * the caller shows the bar only when this is non-empty. `output` is the block's plain text.
 */
export function suggestFixes(input: string, code: number, output: string): Fix[] {
  if (code === 0) return [];
  const out = output.toLowerCase();
  const cmd = input.trim();
  const bin = binary(input);
  const fixes: Fix[] = [];

  // command not found → install it
  if (/command not found|not found: |: command not found|no such command/.test(out)) {
    const hint = installHint(bin);
    if (hint) fixes.push(hint);
  }

  // permission denied running the command → sudo (only when not already sudo)
  if (/permission denied/.test(out) && !/^sudo\b/.test(cmd) && cmd) {
    fixes.push({ label: `sudo ${bin || "…"}`, command: `sudo ${cmd}` });
  }

  // git: no upstream on push → set it
  if (bin === "git" && /no upstream branch|set-upstream|has no upstream/.test(out)) {
    fixes.push({ label: "git push -u origin HEAD", command: "git push -u origin HEAD" });
  }

  // git: not a repository → init
  if (bin === "git" && /not a git repository/.test(out)) {
    fixes.push({ label: "git init", command: "git init" });
  }

  // docker daemon down
  if (bin === "docker" && /cannot connect to the docker daemon|is the docker daemon running/.test(out)) {
    fixes.push(platform === "mac"
      ? { label: "open -a Docker", command: "open -a Docker" }
      : { label: "start docker", command: "sudo systemctl start docker" });
  }

  // Typo correction (e.g. `git stauts` → `git status`) is spec-backed in the daemon
  // (shell.correct), not guessed here — the caller merges it in.

  // de-dupe by command, cap at 3
  const seen = new Set<string>();
  return fixes.filter((f) => !seen.has(f.command) && seen.add(f.command)).slice(0, 3);
}
