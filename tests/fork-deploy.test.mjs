// A FORK_URL deploy embeds a fork's app/ into the Worker. It may do so only when the build pins the exact
// revision its deployer reviewed: the pull record is mutable (its author can replace it at any time), so an
// unpinned deploy would publish code nobody saw. And the build must check the downloaded code without ever running it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { stripJsonc } from "../scripts/jsonc.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
// The kernel keeps a file map as path -> sha256(text) and hashes the sorted pairs (kernel/store.ts revisionOf/codeOf).
// The record's revision and the printed app hash are both that form, so a deploy log can be compared with the kernel.
const kernelFiles = (files) => Object.fromEntries(Object.entries(files).map(([path, text]) => [path, sha256(text)]));
const revisionOf = (files) => sha256(JSON.stringify(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))));
// Independent expected digest for `app` in the kernel's app-file hash form (computed once, by hand, not from the script).
const APP_HASH = "62d68bf8e9772464703584418e885da27487ffef286657f4ef208765c9f3fa5f";

const app = {
  "app/index.js": `// A pinned test app.\nexport default { fetch: () => new Response("pinned app") };\n`,
  "app/page.html": `<!doctype html><html><head><title>Pinned</title></head><body><a href="./">home</a> <a href="/_fabric/try">fork this</a></body></html>\n`,
};
const files = { "kernel/worker.ts": readFileSync(join(repo, "kernel/worker.ts"), "utf8"), ...app };
const revision = revisionOf(kernelFiles(files));
const older = revisionOf(kernelFiles({ ...files, "app/index.js": `${app["app/index.js"]}// an older review\n` }));
const secretApp = { ...app, "app/.env": "TOKEN=not-really-a-secret\n" };
const rejected = revisionOf(kernelFiles({ ...files, ...secretApp })); // a file validate-app refuses without running anything
const stock = readFileSync(join(repo, "app/index.js"), "utf8").slice(0, 60);

// A stand-in for GET /_fabric/pull-requests/<id>: the same JSON shape, served locally.
let origin, reply, hits, server;
before(async () => {
  hits = [];
  server = createServer((request, response) => {
    hits.push(request.url);
    reply(request, response);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
const record = (response, rev = revision, map = app) => {
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ id: "12345678-1234-4234-8234-123456789abc", note: "A pinned fork", status: "open", revision: rev, app: map }));
};
reply = (_request, response) => record(response);
const again = () => (reply = (_request, response) => record(response));

// Runs scripts/bundle-source.mjs in a fresh copy of the repository, the way wrangler does before a deploy.
// The copy list is wrangler.jsonc's watch_dir — the same list bundle-source publishes — plus wrangler.jsonc itself.
// The child fetches the record from this process's server, so it must run while the parent stays live.
const watch = JSON.parse(stripJsonc(readFileSync(join(repo, "wrangler.jsonc"), "utf8"))).build.watch_dir;
if (!Array.isArray(watch) || !watch.length) throw new Error("the fixture needs wrangler.jsonc's build.watch_dir");
const deploy = async (env) => {
  const dir = mkdtempSync(join(tmpdir(), "fabric-fork-deploy-"));
  for (const entry of [...new Set([...watch, "wrangler.jsonc"])]) {
    cpSync(join(repo, entry), join(dir, entry), { recursive: true });
  }
  rmSync(join(dir, "kernel/source.ts"), { force: true }); // a failed build must leave nothing behind
  const { status, out } = await new Promise((resolve) => {
    const child = spawn(process.execPath, ["scripts/bundle-source.mjs"], { cwd: dir, env: { ...process.env, ...env } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (status) => resolve({ status, out }));
  });
  const made = join(dir, "kernel/source.ts");
  const wrote = existsSync(made) ? readFileSync(made, "utf8") : null;
  rmSync(dir, { recursive: true, force: true });
  return { status, out, wrote };
};
const fail = (run, why) => {
  assert.notEqual(run.status, 0, `should have failed: ${why}`);
  assert.equal(run.wrote, null, "a failed build writes nothing");
};

test("an unpinned FORK_URL refuses to embed a mutable record, and says how to pin it", async () => {
  const run = await deploy({ FORK_URL: `${origin}/_fabric/pull-requests/1234` });
  fail(run, "an unpinned deploy must fail");
  assert.match(run.out, /revision/i);
  assert.match(run.out, new RegExp(revision, "i"), "the error names the record's current revision");
});

test("a deploy pinned to the reviewed revision embeds exactly that fork's app", async () => {
  const run = await deploy({ FORK_URL: `${origin}/_fabric/pull-requests/1234?revision=${revision}` });
  assert.equal(run.status, 0, run.out);
  assert.ok(
    hits.some((url) => url.endsWith(`?revision=${revision}`)),
    "the record is fetched with its pin",
  );
  // The test file itself is part of the published source now, so a text marker alone can't prove the embed:
  // the app entry's JSON-escaped form (with \n and \" escapes) appears in the built source only if the fork's
  // app was embedded — the test file holds the same text unescaped, inside a template literal.
  assert.ok(run.wrote.includes(JSON.stringify(app["app/index.js"])), "the fork's app is embedded");
  assert.ok(!run.wrote.includes(stock), "the repository's app is not embedded");
  assert.ok(run.out.includes(APP_HASH), "the build prints the embedded app hash in the kernel's form");
  assert.match(run.out, new RegExp(revision, "i"), "the build prints the pinned revision");
});

test("FORK_REVISION pins the record without touching the URL", async () => {
  const run = await deploy({ FORK_URL: `${origin}/_fabric/pull-requests/1234`, FORK_REVISION: revision.toUpperCase() });
  assert.equal(run.status, 0, run.out);
  assert.ok(run.wrote.includes("pinned app"));
  assert.ok(run.out.includes(APP_HASH), "the build prints the embedded app hash in the kernel's form");
  assert.match(run.out, new RegExp(revision, "i"), "the build prints the pinned revision");
});

test("a deploy pinned to a revision that has moved on refuses", async () => {
  fail(await deploy({ FORK_URL: `${origin}/_fabric/pull-requests/1234?revision=${older}` }), "a stale pin must fail");
  const conflict = await deploy({ FORK_URL: `${origin}/_fabric/pull-requests/1234?revision=${revision}`, FORK_REVISION: older });
  fail(conflict, "two different pins must fail");
  assert.match(conflict.out, /disagree/i);
});

test("a redirect stands between the deployer and the record, and is refused", async () => {
  reply = (request, response) => {
    if (request.url.startsWith("/_fabric/pull-requests/1234")) {
      response.writeHead(302, { location: `${origin}/elsewhere` });
      return response.end();
    }
    record(response);
  };
  const run = await deploy({ FORK_URL: `${origin}/_fabric/pull-requests/1234?revision=${revision}` });
  again();
  fail(run, "a redirect must fail");
  assert.match(run.out, /redirect/i);
  assert.ok(!hits.some((url) => url.startsWith("/elsewhere")), "nothing is fetched behind the redirect");
});

test("a record without a revision can't be pinned", async () => {
  reply = (_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ id: "12345678-1234-4234-8234-123456789abc", note: "Words only", app: null, revision: null }));
  };
  const run = await deploy({ FORK_URL: `${origin}/_fabric/pull-requests/1234?revision=${revision}` });
  again();
  fail(run, "a words-only record must fail");
  assert.match(run.out, /revision/i);
});

test("the downloaded app is validated without being run, and a broken one refuses before anything is written", async () => {
  reply = (_request, response) => record(response, rejected, secretApp);
  const run = await deploy({ FORK_URL: `${origin}/_fabric/pull-requests/1234?revision=${rejected}` });
  again();
  fail(run, "an app that fails validate-app must fail the build");
  assert.match(run.out, /secret/i, "the failure is a static check, not a runtime one");
});

test("validating the fork's app never executes its code in the build", async () => {
  // Top-level code that shouts if anyone imports it. Static checks don't forbid it, so the app is embedded —
  // but the marker must never appear in the build's output: validation checked the files, it didn't run them.
  // The marker is unique per run: this test file is part of the published source and must not contain it.
  const canary = `fork-canary-${process.pid}-${Date.now()}`;
  const shouting = {
    ...app,
    "app/index.js": `process.stdout.write("${canary}");\nprocess.exit?.(7);\nexport default { fetch: () => new Response("pinned app") };\n`,
  };
  reply = (_request, response) => record(response, revisionOf(kernelFiles({ ...files, ...shouting })), shouting);
  const run = await deploy({ FORK_URL: `${origin}/_fabric/pull-requests/1234?revision=${revisionOf(kernelFiles({ ...files, ...shouting }))}` });
  again();
  assert.equal(run.status, 0, run.out);
  assert.ok(run.wrote.includes(canary), "the app is embedded as text");
  assert.ok(!run.out.includes(canary), "the downloaded code was never executed by the build");
});

test("a path that leaves app/ is refused", async () => {
  reply = (_request, response) => record(response, revision, { "app/index.js": app["app/index.js"], "../kernel/worker.ts": "evil" });
  const run = await deploy({ FORK_URL: `${origin}/_fabric/pull-requests/1234?revision=${revision}` });
  again();
  fail(run, "an escaping path must fail");
});
