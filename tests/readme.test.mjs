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

test("nothing that is published runs or copies the default branch", () => {
  // An agent follows these words, so what they fetch has to be code that someone looked at.
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8"),
    pinned =
      /^(?:github:PaulKinlan\/fabric-starter-kit#[a-f0-9]{40}|skills add PaulKinlan\/fabric-starter-kit@[a-f0-9]{40}|raw\.githubusercontent\.com\/PaulKinlan\/fabric-starter-kit\/[a-f0-9]{40}\/)/;
  let found = 0;
  for (const path of ["README.md", "AGENTS.md", "skills/fabric/SKILL.md", "app/page.html", "kernel/worker.ts", "kernel/pages.ts"])
    for (const { index } of read(path).matchAll(/github:PaulKinlan\/|skills add PaulKinlan\/|raw\.githubusercontent\.com\/PaulKinlan\//g)) {
      found++;
      assert.match(read(path).slice(index, index + 160), pinned, path);
    }
  assert.ok(found >= 6);
});

test("the published docs carry no merge conflict markers", () => {
  // A marker that survives a merge renders as garbage in the README, and the site publishes it as its source.
  for (const path of ["README.md", "AGENTS.md", "skills/fabric/SKILL.md"]) {
    for (const [number, line] of readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
      .split("\n")
      .entries()) {
      assert.doesNotMatch(line, /^(?:<{7} |={7}$|>{7} )/, `${path}:${number + 1}`);
    }
  }
});

test("the skill's front matter is YAML that an installer can read", () => {
  // One line of plain text with ": " in it is broken YAML, and an installer then skips the whole skill.
  const [, head] = readFileSync(new URL("../skills/fabric/SKILL.md", import.meta.url), "utf8").split("---\n");
  for (const line of head.trim().split("\n")) {
    const value = line.slice(line.indexOf(": ") + 2);
    if (/^'/.test(value)) assert.match(value, /^'(?:[^']|'')*'$/, line);
    else assert.doesNotMatch(value, /: | #|^[[\]{}&*!|>"%@`]/, line);
  }
});
