#!/usr/bin/env node
// The one local check path: `npm run check`. It looks at this checkout and takes no address:
// the rules for `app/`, then typecheck and the tests that need no server (`test:fast`, which
// includes the lint), then the formatting. Everything CI runs on a pull request, minus the
// wrangler site tests that `npm test` adds.
// A live site is `npm run check:site -- https://<site>/`; another app folder is `npm run check:app -- <dir>`.
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const address = args.find((a) => /^[a-z][a-z0-9+.-]*:\/\//i.test(a));
if (address) {
  console.error(`check looks at this checkout and takes no address. For a live site: npm run check:site -- ${address}`);
  process.exit(2);
}
if (args.length > 0) {
  console.error("check takes no arguments. Another app folder: npm run check:app -- <dir>. A live site: npm run check:site -- <url>.");
  process.exit(2);
}

// The rules for app/ answer in under a second, so they go first. test:fast makes the types and
// the source bundle it needs itself, so this passes on a clean checkout.
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
for (const step of [
  ["run", "check:app"],
  ["run", "test:fast"],
  ["run", "format:check"],
]) {
  const done = spawnSync(npm, step, { stdio: "inherit" });
  if (done.status !== 0) process.exit(done.status ?? 1);
}
