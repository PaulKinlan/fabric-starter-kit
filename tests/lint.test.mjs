// `npm run lint` as a test, so that `npm run test:fast` catches a lint error while you work, and not first in CI. ESLint needs
// npm install first, like typecheck does. It reads eslint.config.js: the rules, and the globals of the place each file runs in.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("eslint finds nothing", { timeout: 120_000 }, () => {
  const run = spawnSync("npm", ["run", "lint"], { encoding: "utf8" });
  assert.equal(run.status, 0, `npm run lint said:\n${run.stdout}${run.stderr}`);
});
