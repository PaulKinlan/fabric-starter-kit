// build.watch_dir in wrangler.jsonc is the one list of what this site publishes: `wrangler dev` watches those paths and
// reruns scripts/bundle-source.mjs, which reads the same list to know what to embed. When a bundled path isn't watched,
// editing it during `npm run dev` leaves the running Worker and its published SOURCE stale (issue #16).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { stripJsonc } from "../scripts/jsonc.mjs";

const made = ["kernel/source.ts"]; // Made by scripts. Never in a checkout.
const notInACheckout = /^(?:\.git|\.wrangler|node_modules|fleet-reports)(?:\/|$)|^\.dev\.vars$/;

const copy = () => {
  const root = process.cwd(),
    dir = mkdtempSync(join(tmpdir(), "fabric-watch-dir-"));
  cpSync(root, dir, { recursive: true, filter: (path) => !notInACheckout.test(relative(root, path)) && !made.includes(relative(root, path)) });
  return dir;
};

const watchDir = (dir) => JSON.parse(stripJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8"))).build.watch_dir;

const bundle = (dir) => {
  const run = spawnSync("node", ["scripts/bundle-source.mjs"], { cwd: dir, encoding: "utf8" });
  assert.equal(run.status, 0, `scripts/bundle-source.mjs said:\n${run.stdout}${run.stderr}`);
  const source = readFileSync(join(dir, "kernel/source.ts"), "utf8");
  return [...source.matchAll(/^ "([^"]+)":/gm)].map((match) => match[1]);
};

const covered = (path, watched) => watched.some((entry) => path === entry || path.startsWith(`${entry}/`));

test("every published path is watched, so editing it rebuilds npm run dev", () => {
  const dir = copy();
  try {
    const watched = watchDir(dir),
      published = bundle(dir);
    assert.ok(published.length > 10, `the bundler published only ${published.length} files`);
    for (const path of published) assert.ok(covered(path, watched), `${path} is published but not watched: editing it doesn't rebuild \`npm run dev\``);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("what watch_dir gains, the bundler publishes", () => {
  const dir = copy();
  try {
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs/note.md"), "# A note the site should publish.\n");
    const config = readFileSync(join(dir, "wrangler.jsonc"), "utf8");
    assert.ok(config.includes(`"watch_dir": [`), "wrangler.jsonc has no watch_dir array");
    writeFileSync(join(dir, "wrangler.jsonc"), config.replace(`"watch_dir": [`, `"watch_dir": ["docs", `));
    const published = bundle(dir);
    assert.ok(published.includes("docs/note.md"), "the bundler didn't take docs/ from watch_dir, so the list has drifted apart");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every watched entry publishes something", () => {
  const dir = copy();
  try {
    const watched = watchDir(dir),
      published = bundle(dir);
    for (const entry of watched)
      assert.ok(
        published.some((path) => path === entry || path.startsWith(`${entry}/`)),
        `watch_dir lists ${entry}, but nothing published comes from it`,
      );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
