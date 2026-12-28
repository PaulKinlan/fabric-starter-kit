// `npm run lint` as a test, so that `npm run test:fast` catches a lint error while you work, and not first in CI. Biome needs
// npm install first, like typecheck does. It reads biome.json.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

test("biome finds nothing", { timeout: 120_000 }, () => {
  const run = spawnSync("npm", ["run", "lint"], { encoding: "utf8" });
  assert.equal(run.status, 0, `npm run lint said:\n${run.stdout}${run.stderr}`);
});

test("biome refuses what the rules refuse, even in a tree that is otherwise clean", { timeout: 120_000 }, (t) => {
  // In a folder of its own with the same biome.json, so that what is refused is the rule, and not a file someone forgot to delete.
  const at = mkdtempSync(join(tmpdir(), "lint-"));
  t.after(() => rmSync(at, { recursive: true, force: true }));
  cpSync("biome.json", join(at, "biome.json"));
  const lint = (path, code) => {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), code);
    const run = spawnSync(process.execPath, [resolve("node_modules/@biomejs/biome/bin/biome"), "lint", "--reporter=github", path], {
      cwd: at,
      encoding: "utf8",
    });
    return { status: run.status, said: `${run.stdout}${run.stderr}` };
  };
  for (const [path, code, rule] of [
    ["scripts/var.mjs", "var counter = 0;\nexport { counter };\n", /noVar/],
    ["scripts/name.mjs", "nowhere();\n", /noUndeclaredVariables/],
    ["app/storage.js", 'export const remember = (value) => localStorage.setItem("k", value);\n', /noRestrictedGlobals/],
    ["app/cookie.js", 'document.cookie = "a=1";\n', /noDocumentCookie/],
  ]) {
    const { status, said } = lint(path, code);
    assert.notEqual(status, 0, `biome accepted ${path}`);
    assert.match(said, rule, path);
  }
  const fine = lint("scripts/storage.mjs", 'export const remember = (value) => localStorage.setItem("k", value);\n');
  assert.equal(fine.status, 0, `only app/ and examples/ are sandboxed: ${fine.said}`);
});
