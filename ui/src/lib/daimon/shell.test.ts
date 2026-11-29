import { expect, test } from "bun:test";
import { sshDest, STREAMING_INTERACTIVE_RE, INTERACTIVE_RE } from "./shell";

// ── sshDest: pull the destination out of an ssh command line ──────────────────

test("sshDest: non-ssh command is null", () => {
  expect(sshDest("ls -la")).toBeNull();
  expect(sshDest("")).toBeNull();
});

test("sshDest: bare host", () => {
  expect(sshDest("ssh example.com")).toBe("example.com");
});

test("sshDest: user@host", () => {
  expect(sshDest("ssh user@host")).toBe("user@host");
});

test("sshDest: inline value flag (-p22) does not swallow the host", () => {
  expect(sshDest("ssh -p22 host")).toBe("host");
});

test("sshDest: separated value flag (-p 22) skips its value", () => {
  expect(sshDest("ssh -p 22 host")).toBe("host");
});

test("sshDest: bundled flags, last letter takes the value (-tp 22)", () => {
  expect(sshDest("ssh -tp 22 host")).toBe("host");
});

test("sshDest: bundle whose last letter is not a value-opt does not skip (-vv host)", () => {
  expect(sshDest("ssh -vv host")).toBe("host");
});

test("sshDest: -- sentinel returns the next token", () => {
  expect(sshDest("ssh -- host")).toBe("host");
  expect(sshDest("ssh --")).toBeNull();
});

test("sshDest: only flags, no host", () => {
  expect(sshDest("ssh -p 22")).toBeNull();
});

// ── STREAMING_INTERACTIVE_RE: block-view streaming sessions ───────────────────

test("STREAMING_INTERACTIVE_RE matches connect commands", () => {
  for (const c of ["ssh host", "sftp host", "mosh host", "nc host 80", "ncat host 80", "telnet host"]) {
    expect(STREAMING_INTERACTIVE_RE.test(c)).toBe(true);
  }
});

test("STREAMING_INTERACTIVE_RE: word-boundary, no bare-prefix false positive", () => {
  expect(STREAMING_INTERACTIVE_RE.test("sshfs host dir")).toBe(false); // ssh\b
  expect(STREAMING_INTERACTIVE_RE.test("netcat host")).toBe(false);    // nc needs a space
  expect(STREAMING_INTERACTIVE_RE.test("ls")).toBe(false);
});

// ── INTERACTIVE_RE: alt-screen takeover before first output ───────────────────

test("INTERACTIVE_RE matches exec/attach and interactive shells", () => {
  for (const c of [
    "kubectl exec -it pod -- sh", "oc attach pod", "docker exec -it c sh",
    "docker run -it img", "podman run -i img", "su - user", "bash -i",
    "sudo su", "sudo -i bash", "python -c 'print(1)'",
  ]) {
    expect(INTERACTIVE_RE.test(c)).toBe(true);
  }
});

test("INTERACTIVE_RE does not match plain subcommands", () => {
  expect(INTERACTIVE_RE.test("kubectl get pods")).toBe(false);
  expect(INTERACTIVE_RE.test("docker ps")).toBe(false);
  expect(INTERACTIVE_RE.test("python app.py")).toBe(false);
});
