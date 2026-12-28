// The GitHub config, read as text: a workflow only shows that it is broken when a push goes red.
// It lives here, and not in tests/, because the site publishes tests/ with its source and not .github/,
// so a test that reads .github/ would fail for everyone who clones a site. ci.yml runs this file by name.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../../", import.meta.url);
// Nothing is read until a test asks, so a missing file fails that test, and not the whole file.
const read = (path) => {
  try {
    return readFileSync(new URL(path, root), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
};
const workflows = () => {
  let names = [];
  try {
    names = readdirSync(new URL(".github/workflows/", root));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return names.filter((name) => /\.ya?ml$/.test(name)).map((name) => [name, read(`.github/workflows/${name}`)]);
};
const dependabot = () => read(".github/dependabot.yml");
const scripts = JSON.parse(read("package.json")).scripts;

test("Dependabot updates the npm dependencies and the actions the workflows use", () => {
  const entries = dependabot().split("- package-ecosystem:").slice(1);
  for (const ecosystem of ["npm", "github-actions"]) {
    const entry = entries.find((part) => new RegExp(`^${ecosystem}(?![-\\w])`).test(part.trim()));
    assert.ok(entry, `no ${ecosystem} entry`);
    assert.match(entry, /^\s*directory:\s*(["']?)\/\1/m, `${ecosystem} entry doesn't look in the repository root`);
    assert.match(entry, /^\s*interval:/m, `${ecosystem} entry has no schedule`);
  }
});

test("Every action a workflow uses is pinned to a commit, not a moving tag", () => {
  const files = workflows();
  assert.ok(files.length > 0, "no .github/workflows");
  for (const [name, text] of files) {
    const used = [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((match) => match[1]);
    assert.ok(used.length > 0, `${name} uses no actions`);
    for (const action of used) assert.match(action, /^[^@]+@[0-9a-f]{40}$/, `${name}: ${action}`);
  }
});

test("Workflows run scripts the repository has, install from the lockfile, and read only", () => {
  const files = workflows();
  assert.ok(files.length > 0, "no .github/workflows");
  for (const [name, text] of files) {
    for (const [, script] of text.matchAll(/\bnpm run ([a-z][\w:-]*)/g)) assert.ok(script in scripts, `${name}: npm run ${script} is not a script`);
    assert.doesNotMatch(text, /\bnpm (install|i|update|up)\b/, `${name}: use npm ci, which fails when the lockfile is out of date`);
    assert.match(text, /\bpermissions:\s*(?:\{|\n)\s*contents:\s*read\b/, `${name}: ask for no more than contents: read`);
  }
});

test("CI runs the checks AGENTS.md names on pull requests and pushes to main, and audits weekly", () => {
  const [name, ci] = workflows().find(([, text]) => text.includes("npm test")) ?? [];
  assert.ok(ci, "no workflow runs npm test");
  assert.match(ci, /^on:[\s\S]*?\bpull_request:/m, `${name}: not on pull requests`);
  assert.match(ci, /^on:[\s\S]*?\bpush:[\s\S]*?\bbranches:\s*\[[^\]]*\bmain\b/m, `${name}: not on pushes to main`);
  assert.match(ci, /^on:[\s\S]*?\bschedule:/m, `${name}: no scheduled run, so a new advisory in an unchanged lockfile is never seen`);
  // npm run check is the one documented path: AGENTS.md step 5 names exactly what runs here.
  for (const command of ["npm ci", "npm run check", "npm test", "npm audit --omit=dev"]) assert.ok(ci.includes(command), `${name}: ${command}`);
  assert.doesNotMatch(ci, /\bnpm run (?:validate|typecheck|lint|format:check)\b/, `${name}: run npm run check, the one documented path, not its parts`);
});
