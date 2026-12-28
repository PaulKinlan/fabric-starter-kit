// `npm run lint` as a test, so that `npm run test:fast` catches a lint error while you work, and not first in CI. ESLint needs
// npm install first, like typecheck does. It reads eslint.config.js: the rules, and the globals of the place each file runs in.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("eslint finds nothing", { timeout: 120_000 }, () => {
  const run = spawnSync("npm", ["run", "lint"], { encoding: "utf8" });
  assert.equal(run.status, 0, `npm run lint said:\n${run.stdout}${run.stderr}`);
});

test("eslint refuses what the rules refuse, even in a tree that is otherwise clean", { timeout: 120_000 }, () => {
  // Through --stdin, so no fixture file has to exist: what is refused is the rule, not a file someone forgot to delete.
  const refused = (filename, code) => {
    const run = spawnSync(process.execPath, ["node_modules/eslint/bin/eslint.js", "--stdin", "--stdin-filename", filename], { encoding: "utf8", input: code });
    assert.notEqual(run.status, 0, `eslint accepted ${JSON.stringify(code)} as ${filename}`);
    return `${run.stdout}${run.stderr}`;
  };
  assert.match(refused("scripts/fixture.mjs", "var counter = 0;\n"), /no-var/, "an accidental var");
  assert.match(refused("app/fixture.js", 'const remember = (value) => localStorage.setItem("k", value);\n'), /no-restricted-globals/, "localStorage in an app");
});
