import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";
import { checkSite } from "../scripts/check-site.mjs";
import { isBlank, ownApp, sha, startSite } from "./harness.mjs";

const app = await startSite({ vars: { REQUIRE_ACCOUNT_TO_PUBLISH: "no" } });
after(app.stop);
const { site, folder, get, post, pull } = app;
const admin = await app.setUp(),
  owner = admin.form;

test("a stranger can find and read the source, and every hash is right", async () => {
  const front = await get("/");
  assert.equal((await fetch(site, { method: "HEAD" })).status, 200);
  assert.match(front.headers.get("link"), /rel="fabric"/);
  assert.match(await front.text(), /<base href="\/">/);
  assert.match(await (await get("/llms.txt")).text(), /_fabric\/pull-requests/);
  const about = await (await get("/_fabric", { accept: "application/json" })).json(),
    files = await (await get(about.source)).json();
  assert.equal(about.protocol, "https://fabric.stevekrouse.com/protocol");
  for (const path of ["app/index.js", "kernel/worker.ts", "AGENTS.md", "skills/fabric/SKILL.md", ".gitignore"])
    assert.equal(sha(Buffer.from(await (await get(`/_fabric/source/live/${path}`)).arrayBuffer())).toString("hex"), files[path], path);
  assert.match((await get("/_fabric/source/live/app/page.html")).headers.get("content-type"), /text\/plain/);
  assert.equal((await get("/_fabric/source/live/.dev.vars")).status, 404);
  const icoFallback = await get("/favicon.ico");
  assert.equal(icoFallback.status, 302);
  assert.match(icoFallback.headers.get("location"), /\/_fabric\/browser\/favicon\.svg$/);
});

test("the site is a Git remote", () => {
  const into = join(folder, "clone");
  execFileSync("git", ["clone", "-q", site, into]);
  execFileSync("git", ["-C", into, "fsck", "--strict"], { stdio: "pipe" });
  assert.equal(readFileSync(join(into, "app/index.js"), "utf8"), readFileSync("examples/garden/index.js", "utf8"));
});

test("a request can't make the site unpack or read without end", async () => {
  assert.equal(
    (await fetch(`${site}/git-upload-pack`, { method: "POST", headers: { "content-encoding": "gzip" }, body: gzipSync(Buffer.alloc(30_000_000)) })).status,
    413,
  );
  assert.equal((await fetch(`${site}/git-upload-pack`, { method: "POST", headers: { "content-encoding": "gzip" }, body: "not gzip" })).status, 400);
  assert.equal((await fetch(`${site}/git-upload-pack`, { method: "POST", body: Buffer.alloc(300_000, "0") })).status, 413);
  for (const path of ["/_fabric/source/live/%E0%A4%A", "/_fabric/source/live/%"]) assert.equal((await get(path)).status, 404, path);
});

test("an agent without an account makes an app, and app/ runs", async () => {
  const sent = await post("/_fabric/forks", { note: "A blank page", changes: ownApp }),
    made = await sent.json();
  assert.equal(sent.status, 201);
  assert.equal(made.url, `${site}/_fabric/try#change=${made.id}`);
  assert.equal(made.gitUrl, `${site}/_fabric/git/forks/${made.id}`);
  const forkCloneDir = join(folder, "fork-clone");
  execFileSync("git", ["clone", "-q", made.gitUrl, forkCloneDir]);
  execFileSync("git", ["-C", forkCloneDir, "fsck", "--strict"], { stdio: "pipe" });
  assert.equal(readFileSync(join(forkCloneDir, "app/index.js"), "utf8"), readFileSync("app/index.js", "utf8"));
  const tryHtml = await (await get("/_fabric/try")).text();
  assert.ok(tryHtml.includes('id="git-bar"') && tryHtml.includes('id="git-url"'), "/_fabric/try shows git clone bar");
  assert.ok(tryHtml.includes('id="file-list"') && tryHtml.includes('id="active-file"') && tryHtml.includes('id="fork"'), "/_fabric/try renders 3-column IDE");
  assert.ok(!tryHtml.includes('<select name="path">'), "/_fabric/try replaces select dropdown with file list");
  const changeHtml = await (await get(`/_fabric/changes/${made.id}`)).text();
  assert.ok(changeHtml.includes(`git clone ${site}/_fabric/git/forks/${made.id}`), "change page shows fork git clone command");
  assert.ok(changeHtml.includes(`/_fabric/run/${made.id}`), "change page links to fullscreen runner");

  // Fullscreen runner, per-fork /_fabric, and fork deploy page.
  const runRes = await get(`/_fabric/run/${made.id}`);
  assert.equal(runRes.status, 200);
  assert.equal(runRes.headers.get("link"), `</_fabric/forks/${made.id}/_fabric>; rel="fabric"`);
  const runHtml = await runRes.text();
  assert.ok(runHtml.includes("/_fabric/browser/run.js"));
  assert.ok(runHtml.includes("allow-popups-to-escape-sandbox"));
  const forkFabJson = await (await get(`/_fabric/forks/${made.id}/_fabric`, { accept: "application/json" })).json();
  assert.equal(forkFabJson.starterKit.forkId, made.id);
  assert.equal(forkFabJson.source, `/_fabric/forks/${made.id}/_fabric/source`);
  assert.equal(forkFabJson.inbox, `/_fabric/forks/${made.id}/_fabric/inbox`);
  const tryDeployHtml = await (await get("/_fabric/try")).text();
  assert.ok(tryDeployHtml.includes("Fork / Deploy"), "top nav labels /_fabric/fork as Fork / Deploy");
  assert.ok(tryDeployHtml.includes('id="deploy-it"'), "/_fabric/try visiting bar includes Deploy button");
  assert.ok(tryDeployHtml.includes('id="git-deploy"'), "/_fabric/try git bar includes Deploy button");
  const forkFabText = await (await get(`/_fabric/forks/${made.id}/_fabric`)).text();
  assert.match(forkFabText, /git clone /);
  assert.match(forkFabText, /If-None-Match/);
  assert.match(
    forkFabText,
    new RegExp(`FORK_URL=${site}/_fabric/pull-requests/${made.id}\\?revision=[0-9a-f]{64}`),
    "the fork message prints the deploy URL pinned to its revision",
  );
  const forkManifest = await (await get(forkFabJson.source)).json();
  const forkIndexRes = await get(`${forkFabJson.source}/app/index.js`);
  const forkIndexBytes = Buffer.from(await forkIndexRes.arrayBuffer());
  assert.equal(sha(forkIndexBytes).toString("hex"), forkManifest["app/index.js"]);
  assert.match(forkIndexRes.headers.get("content-type"), /text\/plain/);
  assert.equal(forkIndexRes.headers.get("x-content-type-options"), "nosniff");
  const forkDeployRes = await get(`/_fabric/fork?from=${made.id}`);
  assert.equal(forkDeployRes.status, 200);
  assert.match(forkDeployRes.headers.get("content-security-policy") ?? "", /connect-src 'self' https:\/\/api\.github\.com/);
  const forkDeployHtml = await forkDeployRes.text();
  assert.ok(forkDeployHtml.includes('id="gh-import-open"'));
  assert.ok(forkDeployHtml.includes('id="gh-repo"'));
  assert.ok(forkDeployHtml.includes('id="gh-watch"'));
  assert.ok(forkDeployHtml.includes('id="gh-setup-code"'));
  assert.ok(forkDeployHtml.includes('id="gh-setup-copy"'));
  assert.ok(forkDeployHtml.includes("https://dash.cloudflare.com/?to=/:account/workers-and-pages/create"));
  assert.ok(!forkDeployHtml.includes("deploy.workers.cloudflare.com"));
  assert.ok(forkDeployHtml.includes('windowfeatures="split,splitposition=right,splitsize=55"'));
  assert.ok(forkDeployHtml.includes(`${site}/_fabric/git/forks/${made.id}.git`));
  // What the script says names the button that is on the page, and it promises no tab that a browser would block.
  const deployScript = await (await get("/_fabric/browser/fork-deploy.js")).text(),
    connect = "Connect repo in Cloudflare";
  assert.ok(deployScript.includes("split,splitposition=right,splitsize=55") && forkDeployHtml.includes(`>${connect}</a>`));
  assert.ok(deployScript.includes(`Import complete! Click ${connect}`) && !/make sure it's public|click Deploy|Auto-open/i.test(deployScript + forkDeployHtml));
  assert.equal(deployScript.match(/window\.open\(/g).length, 1, "only in the click on Copy Git URL");
  const repoWrangler = readFileSync("wrangler.jsonc", "utf8");
  assert.doesNotMatch(repoWrangler, /"(PASSKEY_HOME|ADDRESSES)"\s*:/, "wrangler.jsonc omits PASSKEY_HOME and ADDRESSES from active vars");
  const smartRefsRes = await get("/_fabric/git/info/refs?service=git-upload-pack");
  assert.equal(smartRefsRes.status, 200);
  assert.match(smartRefsRes.headers.get("content-type") ?? "", /application\/x-git-upload-pack-advertisement/);
  assert.ok((await smartRefsRes.text()).startsWith("001e# service=git-upload-pack\n0000"));
  const forkSmartRefs = await get(`/_fabric/git/forks/${made.id}.git/info/refs?service=git-upload-pack`);
  assert.equal(forkSmartRefs.status, 200);
  assert.match(forkSmartRefs.headers.get("content-type") ?? "", /application\/x-git-upload-pack-advertisement/);
  const smartForkCloneDir = join(folder, "fork-clone-smart");
  execFileSync("git", ["clone", "-q", `${site}/_fabric/git/forks/${made.id}.git`, smartForkCloneDir]);
  execFileSync("git", ["-C", smartForkCloneDir, "fsck", "--strict"], { stdio: "pipe" });
  const clonedWrangler = readFileSync(join(smartForkCloneDir, "wrangler.jsonc"), "utf8");
  assert.doesNotMatch(clonedWrangler, /"(PASSKEY_HOME|ADDRESSES)"\s*:/, "cloned fork wrangler.jsonc omits PASSKEY_HOME and ADDRESSES");
  assert.match(clonedWrangler, /"name":\s*"a-blank-page"/, "cloned fork wrangler.jsonc auto-slugifies name");
  const clonedPkg = readFileSync(join(smartForkCloneDir, "package.json"), "utf8");
  assert.match(clonedPkg, /"name":\s*"a-blank-page"/, "cloned fork package.json auto-slugifies name");
  assert.equal((await post("/_fabric/forks", { note: "Only words" })).status, 400);
  assert.ok(!(await (await get("/_fabric/pull-requests")).json()).some(({ id }) => id === made.id), "the owner isn't asked to merge it");
  assert.ok((await (await get("/_fabric/forks")).json()).some(({ id }) => id === made.id));
  assert.match(await (await get("/_fabric/forks", { accept: "text/html" })).text(), /A blank page/);
  assert.equal((await get(`/_fabric/forks/${made.id}/`)).status, 404, "it doesn't run on the server");
  const again = await (await post(new URL(made.statusUrl).pathname, { note: "Still blank", changes: ownApp })).json();
  assert.equal(again.id, made.id);
  assert.equal((await owner("pull", { id: made.id, action: "merge", revision: (await pull(made.id)).revision })).status, 303);
  assert.ok((await get("/")).status < 400, "the app in app/ answers");
  if (!isBlank) return;
  assert.ok((await (await get("/")).text()).includes(`Read ${site}/_fabric first`));
  const frontHtml = await (await get("/")).text();
  for (const agent of ["antigravity.google/", "chatgpt.com/", "claude.ai/new", "claude.ai/code", "gemini.google.com/app", "www.perplexity.ai/search"])
    assert.ok(frontHtml.includes(`href="https://${agent}"`), agent);
  for (const proto of ["antigravity://open?prompt={q}", "codex://new?prompt={q}", "claude://claude.ai/new?q={q}", "claude-cli://open?q={q}"])
    assert.ok(frontHtml.includes(`data-protocol="${proto}"`), proto);
  for (const marker of [
    "AGENTS.md",
    "npx skills add PaulKinlan/fabric-starter-kit",
    "/_fabric/source/live/skills/fabric/SKILL.md",
    "git clone ",
    "/_fabric/try",
    "/_fabric/fork",
    'id="agent-live"',
    '<textarea id="want"',
    'id="voice-btn"',
    "data-site=",
  ])
    assert.ok(frontHtml.includes(marker), `homepage missing ${marker}`);
  const voicePageRes = await get("/_fabric/voice");
  assert.equal(voicePageRes.status, 200);
  assert.match(voicePageRes.headers.get("content-type"), /text\/html/);
  assert.doesNotMatch(voicePageRes.headers.get("content-security-policy") ?? "", /\bsandbox\b/);
  assert.match(voicePageRes.headers.get("content-security-policy") ?? "", /script-src 'self'/);
  assert.ok((await voicePageRes.text()).includes("/_fabric/browser/voice.js"));
  const voiceJsRes = await get("/_fabric/browser/voice.js");
  assert.equal(voiceJsRes.status, 200);
  assert.match(voiceJsRes.headers.get("content-type"), /javascript/);
  assert.match((await get("/copy.js")).headers.get("content-type"), /javascript/);
  const appFavicon = await get("/favicon.svg");
  assert.equal(appFavicon.status, 200);
  assert.match(appFavicon.headers.get("content-type"), /image\/svg\+xml/);
  const appManifest = await get("/manifest.webmanifest");
  assert.equal(appManifest.status, 200);
  assert.match(appManifest.headers.get("content-type"), /application\/manifest\+json/);
  assert.equal((await appManifest.json()).short_name, "Fabric");
  for (const meta of ['rel="icon"', 'rel="manifest"', 'name="theme-color"', 'property="og:title"'])
    assert.ok(frontHtml.includes(meta), `homepage missing ${meta}`);
  const kernelFavicon = await get("/_fabric/browser/favicon.svg");
  assert.equal(kernelFavicon.status, 200);
  assert.match(kernelFavicon.headers.get("content-type"), /image\/svg\+xml/);
  assert.equal(kernelFavicon.headers.get("x-content-type-options"), "nosniff");
  assert.match(kernelFavicon.headers.get("content-security-policy"), /sandbox/);
});

test("deterministic checkSite passes against the live starter site", async () => {
  const report = await checkSite(site, { allFiles: true });
  assert.equal(
    report.ok,
    true,
    JSON.stringify(
      report.checks.filter((c) => c.level === "FAIL"),
      null,
      2,
    ),
  );
  assert.equal(report.failed, 0);
});
