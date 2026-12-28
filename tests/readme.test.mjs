import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const lines = readme.split("\n");

test("README remote execution is pinned to an immutable commit", () => {
  const commands = lines.filter((line) => line.includes("npx --yes github:PaulKinlan/fabric-starter-kit"));
  assert.equal(commands.length, 2, "keep both remote execution examples covered");
  for (const command of commands) {
    assert.match(command, /npx --yes github:PaulKinlan\/fabric-starter-kit#[a-f0-9]{40}(?:\s|$)/, command);
  }
});

test("README skill installation is pinned to an immutable commit", () => {
  const commands = lines.filter((line) => line.includes("npx skills add PaulKinlan/fabric-starter-kit"));
  assert.equal(commands.length, 1, "keep the skill installation example covered");
  for (const command of commands) {
    assert.match(command, /npx skills add PaulKinlan\/fabric-starter-kit@[a-f0-9]{40}(?:\s|$)/, command);
  }
});

test("the skill's front matter is YAML that an installer can read", () => {
  // One line of plain text with ": " in it is broken YAML, and an installer then skips the whole skill.
  const [, head] = readFileSync(new URL("../skills/fabric/SKILL.md", import.meta.url), "utf8").split("---\n");
  for (const line of head.trim().split("\n")) {
    const value = line.slice(line.indexOf(": ") + 2);
    if (/^'/.test(value)) assert.match(value, /^'(?:[^']|'')*'$/, line);
    else assert.doesNotMatch(value, /: | #|^[\[\]{}&*!|>"%@`]/, line);
  }
});
