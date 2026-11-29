import { expect, test } from "bun:test";
import { commandKind } from "./commandKind";

test("plain program maps to its kind", () => {
  expect(commandKind("git status")).toBe("git");
  expect(commandKind("kubectl get pods")).toBe("kubernetes");
});

test("unrecognised command is null", () => {
  expect(commandKind("ls -la")).toBeNull();
  expect(commandKind("")).toBeNull();
});

test("absolute path is stripped to the program name", () => {
  expect(commandKind("/usr/bin/git log")).toBe("git");
});

test("wrappers are skipped to the real program", () => {
  expect(commandKind("sudo docker ps")).toBe("docker");
  expect(commandKind("watch -n 1 kubectl get pods")).toBe("kubernetes");
  expect(commandKind("env nohup node server.js")).toBe("node");
});

test("leading env assignment is skipped", () => {
  expect(commandKind("FOO=bar python app.py")).toBe("python");
});

test("compound line: first recognised segment wins", () => {
  expect(commandKind("cd app && k9s")).toBe("kubernetes");
  expect(commandKind("git pull | less")).toBe("git");
});

test("aliases are not resolved — program name only", () => {
  expect(commandKind("g status")).toBeNull();
});
