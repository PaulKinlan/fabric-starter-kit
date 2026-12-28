// `npm run typecheck` has to pass on a clean checkout. tsconfig.json needs worker-configuration.d.ts, and kernel/reports.ts
// needs kernel/source.ts, and both are made by scripts and ignored by git, so the script has to make them itself.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";

const made = ["worker-configuration.d.ts", "kernel/source.ts"]; // Made by scripts. Never in a checkout.
const notInACheckout = /^(?:\.git|\.wrangler|node_modules|fleet-reports)(?:\/|$)|^\.dev\.vars$/;

test("npm run typecheck passes on a clean checkout", { timeout: 180_000 }, () => {
  const root = process.cwd(),
    dir = mkdtempSync(join(tmpdir(), "fabric-typecheck-"));
  try {
    // A clean checkout is what git tracks: nothing that scripts make, no local state and no secrets.
    cpSync(root, dir, { recursive: true, filter: (path) => !notInACheckout.test(relative(root, path)) && !made.includes(relative(root, path)) });
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
    for (const path of made) assert.equal(existsSync(join(dir, path)), false, `${path} is made by a script, so a clean checkout hasn't got it`);

    const run = spawnSync("npm", ["run", "typecheck"], { cwd: dir, encoding: "utf8" });
    assert.equal(run.status, 0, `npm run typecheck said:\n${run.stdout}${run.stderr}`);
    for (const path of made) assert.ok(existsSync(join(dir, path)), `typecheck made ${path}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
