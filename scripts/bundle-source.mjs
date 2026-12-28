// Writes kernel/source.ts: every file of this repository, as text. A deployed Worker can't read its repository, and a Fabric site
// has to publish the code that it runs. Wrangler runs this before each dev start and deploy, so it can't be forgotten.
// @ts-check
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { stripJsonc } from "./jsonc.mjs";
import { SECRET_PATH_RE } from "./shared.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { formatReport, validateApp } from "./validate-app.mjs";

const app = process.env.APP_FOLDER ?? "app"; // The tests use examples/garden.
// What to publish is the one list in wrangler.jsonc: build.watch_dir. Wrangler watches it during `npm run dev` and reruns
// this script when anything under it changes, and the same list here says what to embed, so the two can't drift.
const watch = JSON.parse(stripJsonc(readFileSync("wrangler.jsonc", "utf8"))).build?.watch_dir;
if (!Array.isArray(watch) || watch.length === 0) throw new Error("wrangler.jsonc has no build.watch_dir. It is the list of what this site publishes.");
const files = [];
for (const entry of watch) {
  if (entry.startsWith("/") || entry.split("/").includes("..")) throw new Error(`watch_dir entry ${entry} isn't a relative path inside this repository.`);
  let stats;
  try {
    stats = statSync(entry);
  } catch {
    throw new Error(`watch_dir lists ${entry}, but there is no such file or folder to publish.`);
  }
  if (stats.isDirectory()) {
    for (const found of readdirSync(entry, { recursive: true, withFileTypes: true }))
      if (found.isFile()) files.push(`${found.parentPath}/${found.name}`.replaceAll("\\", "/"));
  } else files.push(entry);
}
// All of this becomes public. So a name that keys have stops the build, and what an editor or a system hides in a folder stays out.
const secret = files.filter((path) => SECRET_PATH_RE.test(path));
if (secret.length) throw new Error(`${secret.join(", ")} looks like a secret, and everything in these folders is published. Move it out of them.`);
/** @param {string} path */
const hidden = (path) => path.includes("/") && path.split("/").some((part) => part.startsWith("."));
for (const path of files.filter(hidden)) console.warn(`${path} is hidden, so it isn't published`);

/** What to publish, as a map from path to text. */
/** @type {Record<string, string>} */
const source = {};
for (const path of files.filter((path) => path !== "kernel/source.ts" && !path.startsWith("kernel/source.ts.") && !hidden(path)).sort()) {
  if (path.startsWith("app/") && app !== "app") continue;
  const bytes = readFileSync(path),
    text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes)) throw new Error(`${path} isn't text. The starter only publishes text.`);
  source[path] = text;
  if (app !== "app" && path.startsWith(`${app}/`)) source[`app${path.slice(app.length)}`] = text;
}
/** @param {string} text */
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
// The kernel keeps a file map as path -> sha256(text) (kernel/core.ts, kernel/store.ts) and hashes it exactly like this
// (revisionOf, and codeOf over the app/ entries), so a deploy log line can be compared with what the kernel stores.
/** @param {Record<string, string>} files */
const revisionOf = (files) => sha256(JSON.stringify(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))));
const REVISION_SHAPE = /^[0-9a-f]{64}$/i;
if (process.env.FORK_URL) {
  // A pull record is mutable: its author can replace the code at any time. A deploy may embed it only when the build
  // pins the exact revision the deployer reviewed, and the record still carries that revision.
  let url;
  try {
    url = new URL(process.env.FORK_URL);
  } catch {
    throw new Error(`FORK_URL ${process.env.FORK_URL} isn't a URL`);
  }
  const asked = url.searchParams.get("revision"),
    fromEnv = process.env.FORK_REVISION;
  if (asked && !REVISION_SHAPE.test(asked))
    throw new Error(`The ?revision= on FORK_URL must be a SHA-256 revision: 64 hex characters, not ${JSON.stringify(asked)}`);
  if (fromEnv && !REVISION_SHAPE.test(fromEnv)) throw new Error(`FORK_REVISION must be a SHA-256 revision: 64 hex characters, not ${JSON.stringify(fromEnv)}`);
  if (asked && fromEnv && asked.toLowerCase() !== fromEnv.toLowerCase())
    throw new Error(`FORK_REVISION and the ?revision= on FORK_URL disagree (${fromEnv} vs ${asked}). Pin one revision, the one you reviewed.`);
  const res = await fetch(url, { headers: { accept: "application/json" }, redirect: "manual" }).catch((err) => {
    throw new Error(`FORK_URL ${url} could not be fetched: ${err.cause?.message ?? err.message}`);
  });
  if (res.status === 0 || (res.status >= 300 && res.status < 400)) {
    throw new Error(
      `FORK_URL answered with a redirect (status ${res.status}${res.headers.get("location") ? ` to ${res.headers.get("location")}` : ""}). A Fabric pull record answers directly, and a redirect could serve different code to different machines. Use the record's own address: <site>/_fabric/pull-requests/<id>?revision=<sha-256>`,
    );
  }
  if (!res.ok) throw new Error(`FORK_URL ${url} returned ${res.status}`);
  const payload = await res.json().catch(() => {
    throw new Error(`FORK_URL ${url} didn't return JSON with accept: application/json`);
  });
  const revision = typeof payload?.revision === "string" && REVISION_SHAPE.test(payload.revision) ? payload.revision.toLowerCase() : null;
  if (!revision)
    throw new Error(
      "FORK_URL returned no revision to pin. A Fabric pull record answers with a SHA-256 `revision`; refusing to embed code that can't be pinned.",
    );
  const pinned = (asked ?? fromEnv)?.toLowerCase();
  if (!pinned) {
    throw new Error(
      `FORK_URL serves the live, mutable pull record, so a deploy must pin the revision it reviewed. The record is now at revision ${revision}. If you have reviewed exactly that revision, deploy with FORK_URL="${url.origin}${url.pathname}?revision=${revision}" (or set FORK_REVISION=${revision}). If you reviewed another revision, the fork has moved on: read the record again, review what is there now, then pin that.`,
    );
  }
  if (revision !== pinned) {
    throw new Error(
      `The fork changed since it was pinned: FORK_REVISION/${asked ? "?revision=" : ""} is ${pinned}, the record is now ${revision}. The reviewed code isn't what would be embedded. Re-read ${url.origin}${url.pathname}, review it, then pin its current revision.`,
    );
  }
  const forkApp = payload?.app;
  if (!forkApp || typeof forkApp !== "object" || Array.isArray(forkApp) || !Object.keys(forkApp).some((k) => k === "app/index.js")) {
    throw new Error("FORK_URL did not return a valid Fabric fork JSON with app/index.js");
  }
  for (const [key, val] of Object.entries(forkApp)) {
    if (!key.startsWith("app/") || key.includes("..") || key.includes("\\") || typeof val !== "string") {
      throw new Error(`Invalid fork app entry: ${key}`);
    }
  }
  // The pinned revision is a claim the record makes about itself; the bytes below are what actually gets embedded.
  // They are only checked, never run: validate-app is told not to execute anything, because downloaded code must not
  // run inside the build with this process's files, network and credentials.
  const scratch = mkdtempSync(join(tmpdir(), "fabric-fork-app-"));
  try {
    for (const [key, val] of Object.entries(forkApp)) {
      const rel = key.slice("app/".length);
      mkdirSync(dirname(join(scratch, rel)), { recursive: true });
      writeFileSync(join(scratch, rel), val);
    }
    const report = await validateApp({ appDir: scratch, repo: false, runtime: false });
    if (!report.ok)
      throw new Error(
        `The fork's app/ doesn't hold to the rules for app/ (scripts/validate-app.mjs):\n${formatReport(report)
          .split("\n")
          .filter((line) => line.startsWith("FAIL"))
          .join("\n")}`,
      );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  for (const key of Object.keys(source)) if (key.startsWith("app/")) delete source[key];
  for (const [key, val] of Object.entries(forkApp)) source[key] = val;
  console.log(`Fork pinned at revision ${revision}`);
  console.log(
    `Embedded app SHA-256 (kernel app-file hash, path -> sha256): ${revisionOf(Object.fromEntries(Object.entries(forkApp).map(([path, text]) => [path, sha256(text)])))}`,
  );
}
const text = JSON.stringify(Object.fromEntries(Object.entries(source).sort(([a], [b]) => (a < b ? -1 : 1))), null, 1);
const made = `// Made by scripts/bundle-source.mjs. Don't edit.\n// Names everything below, so that a start with the same source has nothing to compare.\nexport const SOURCE_HASH = ${JSON.stringify(sha256(text))};\nexport const SOURCE: Record<string, string> = ${text};\n`;
let before = "";
try {
  before = readFileSync("kernel/source.ts", "utf8");
} catch {
  /* a clean checkout has no kernel/source.ts yet */
}
if (before !== made) {
  // Writing it anyway would restart `wrangler dev` forever.
  // In one step, because tests and other servers may be reading it.
  const next = `kernel/source.ts.${process.pid}`;
  writeFileSync(next, made);
  renameSync(next, "kernel/source.ts");
}
