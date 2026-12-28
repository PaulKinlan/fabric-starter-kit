// The scripts: what they refuse, and what they say then. No server but a small one in here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { STARTER_APP_HASH } from "../kernel/starter.ts";
import { checkSite } from "../scripts/check-site.mjs";
import { workerAt } from "../scripts/claim.mjs";
import { appHash, isMain, SECRET_PATH_RE } from "../scripts/shared.mjs";
import { validateApp } from "../scripts/validate-app.mjs";
import { stripJsonc } from "../scripts/jsonc.mjs";

const run = (args, options = {}) => spawnSync(process.execPath, args, { encoding: "utf8", ...options });
const folder = (t, name = "scripts-") => {
  const at = mkdtempSync(join(tmpdir(), name));
  t.after(() => rmSync(at, { recursive: true, force: true }));
  return at;
};
const packageJson = JSON.parse(readFileSync("package.json", "utf8"));

// A copy of what the bundler reads, so that a test can put something wrong into it. Taken from watch_dir itself, so that the
// list here can't drift from the one in wrangler.jsonc.
const copy = (t) => {
  const at = folder(t);
  const watch = JSON.parse(stripJsonc(readFileSync("wrangler.jsonc", "utf8"))).build.watch_dir;
  for (const name of watch) cpSync(name, join(at, name), { recursive: true });
  return at;
};
const bundled = async (at) => (await import(`${pathToFileURL(join(at, "kernel/source.ts")).href}?${Math.random()}`)).SOURCE;

test("the bundle has no secret and nothing hidden in it", async (t) => {
  const at = copy(t),
    bundle = () => run(["scripts/bundle-source.mjs"], { cwd: at });
  writeFileSync(join(at, "kernel/.DS_Store"), Buffer.from([0, 255, 254]));
  mkdirSync(join(at, "examples/.idea"));
  writeFileSync(join(at, "examples/.idea/notes.txt"), "mine");
  const made = bundle();
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stderr, /kernel\/\.DS_Store is hidden/);
  const source = await bundled(at);
  assert.ok(source["kernel/worker.ts"] && source[".gitignore"] && source[".dev.vars.example"]);
  assert.deepEqual(
    Object.keys(source).filter((path) => /DS_Store|idea|source\.ts/.test(path)),
    [],
  );
  assert.deepEqual(
    readdirSync(join(at, "kernel")).filter((name) => name.startsWith("source.ts")),
    ["source.ts"],
    "nothing half-written is left",
  );

  const before = readFileSync(join(at, "kernel/source.ts"), "utf8");
  for (const name of ["scripts/.env", "tests/site.pem", "examples/garden/.dev.vars", "app/id_rsa"]) {
    writeFileSync(join(at, name), "secret");
    const refused = bundle();
    assert.notEqual(refused.status, 0, name);
    assert.ok(refused.stderr.includes(name), name);
    assert.equal(readFileSync(join(at, "kernel/source.ts"), "utf8"), before);
    rmSync(join(at, name));
  }
});

test("only the blank page has the starter's name", { skip: existsSync("app/copy.txt") ? false : "app/ holds another app" }, (t) => {
  assert.equal(appHash("app"), STARTER_APP_HASH, "app/ changed. If it is still the blank page, run npm run starter");
  const at = copy(t);
  writeFileSync(join(at, "app/index.js"), "export default { fetch: () => new Response('mine') };");
  run(["scripts/bundle-source.mjs"], { cwd: at });
  assert.ok(readFileSync(join(at, "kernel/starter.ts"), "utf8").includes(STARTER_APP_HASH), "another app in app/ doesn't take the name over");
  assert.notEqual(appHash("examples/garden"), STARTER_APP_HASH);
});

test("the setup code goes to the Worker that the address names", () => {
  const at = (address, name) => workerAt(new URL(address), name);
  assert.equal(at("https://my-app.ada.workers.dev/"), "my-app");
  assert.equal(at("https://my-app.ada.workers.dev/", "other"), "other");
  assert.equal(at("https://example.com/"), null);
  assert.equal(at("https://workers.dev.example.com/"), null);
  for (const args of [[], ["my-app.example"], ["file:///x"], ["https://example.com/", "--nam", "x"]]) {
    const { status, stdout, stderr } = run(["scripts/claim.mjs", ...args]);
    assert.equal(status, 1);
    assert.doesNotMatch(stdout + stderr, /\n\s+at |#code=/, String(args));
  }
});

test("a claim that fails gives no link", (t) => {
  const at = folder(t);
  cpSync("scripts", join(at, "scripts"), { recursive: true });
  const missing = run(["scripts/claim.mjs", "https://my-app.ada.workers.dev/"], { cwd: at });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /npm install/);
  // A stand-in for Wrangler, that says what it was given.
  mkdirSync(join(at, "node_modules/wrangler/bin"), { recursive: true });
  const fake = join(at, "node_modules/wrangler/bin/wrangler.js");
  writeFileSync(fake, "process.exit(3)");
  const failed = run(["scripts/claim.mjs", "https://my-app.ada.workers.dev/"], { cwd: at });
  assert.equal(failed.status, 1);
  assert.doesNotMatch(failed.stdout, /#code=/);
  writeFileSync(fake, 'process.stdout.write(process.argv.slice(2).join(" ") + "\\n" + require("node:fs").readFileSync(0, "utf8") + "\\n")');
  const good = run(["scripts/claim.mjs", "https://my-app.ada.workers.dev/"], { cwd: at });
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /secret put SETUP_CODE --name my-app/);
  const [, code] = /#code=(\S+)/.exec(good.stdout);
  assert.ok(code.length >= 24 && good.stdout.split(code).length === 3, "Wrangler got the same code as the link");
});

test("the checks run from a folder with a space and through a link, and say what is wrong in words", (t) => {
  assert.equal(isMain(import.meta.url, "/elsewhere.mjs"), false);
  const at = join(folder(t), "a folder é");
  cpSync("scripts", join(at, "scripts"), { recursive: true });
  symlinkSync(join(at, "scripts/check-site.mjs"), join(at, "check"));
  for (const script of ["scripts/check-site.mjs", "check"]) {
    const { status, stderr } = run([join(at, script), "example.com"]);
    assert.equal(status, 1, script);
    assert.match(stderr, /needs its https:\/\//, script);
  }
  assert.match(run([join(at, "scripts/validate-app.mjs"), join(at, "none")]).stdout, /directory not found/);
  for (const [script, target] of [
    ["check-site", "http://127.0.0.1:1/"],
    ["validate", "http://127.0.0.1:1/"],
    ["validate", "ftp://example.com/"],
  ]) {
    const { status, stderr } = run([`scripts/${script}.mjs`, target]);
    assert.equal(status, 1);
    assert.ok(stderr.includes(target), stderr);
    assert.doesNotMatch(stderr, /\n\s+at /);
  }
});

test("the script names say what they check: check looks here, check:site at a live site", () => {
  const s = packageJson.scripts;
  // check is the one local path. It runs a script of its own, so it can refuse an address instead of ignoring it.
  assert.equal(s.check, "node scripts/check.mjs");
  assert.equal(s["check:app"], "node scripts/validate-app.mjs");
  assert.equal(s["check:site"], "node scripts/check-site.mjs");
  // The old names stay, as pass-throughs, so every command has one home. The trailing -- keeps
  // the inner npm from eating flags such as --json for itself.
  assert.equal(s.validate, "node scripts/validate.mjs"); // also the bin: fabric-check entry
  assert.equal(s["validate:app"], "npm run check:app --");
  assert.equal(s["validate:site"], "npm run check:site --");
  // What check runs has to be made of names this file just proved are there.
  const gate = readFileSync("scripts/check.mjs", "utf8");
  for (const step of ["check:app", "test:fast", "format:check"]) assert.ok(gate.includes(`"run", "${step}"`), `scripts/check.mjs runs npm run ${step}`);
});

test("the old names forward every argument, flags included", () => {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  // --json is a flag the inner npm would keep for itself without the trailing --: the JSON
  // the script printed would come back as PASS lines.
  const through = spawnSync(npm, ["run", "--silent", "validate:app", "--", "examples/garden", "--json"], { encoding: "utf8" });
  const report = JSON.parse(through.stdout);
  assert.equal(report.ok, true, through.stdout.slice(0, 200));
  assert.ok(report.passed > 0, through.stdout.slice(0, 200));
});

test("check takes no address and no other argument, and says where each belongs", (t) => {
  const at = folder(t);
  cpSync("scripts", join(at, "scripts"), { recursive: true });
  const withAddress = run([join(at, "scripts/check.mjs"), "https://example.com/"]);
  assert.notEqual(withAddress.status, 0);
  assert.match(withAddress.stderr, /check:site/);
  assert.match(withAddress.stderr, /https:\/\/example\.com\//);
  const withFlag = run([join(at, "scripts/check.mjs"), "--json"]);
  assert.notEqual(withFlag.status, 0);
  assert.match(withFlag.stderr, /takes no arguments/);
});

test("each test file is in one of the two test commands", () => {
  const inside = (name) => packageJson.scripts[name].match(/tests\/\S+\.test\.mjs/g).flatMap((path) => (path.includes("*") ? globSync(path) : [path]));
  const fast = inside("test:fast"),
    site = inside("test:site"),
    all = readdirSync("tests")
      .filter((name) => name.endsWith(".test.mjs"))
      .map((name) => `tests/${name}`);
  // typecheck.test.mjs runs what test:fast starts with, so only the whole run has it.
  assert.deepEqual([...fast, ...site, "tests/typecheck.test.mjs"].sort(), all.sort());
});

// Each rule of validate-app, with an app that breaks only that one.
const good = {
  "index.js": 'export default { fetch: () => new Response("<head></head><a href=\'/_fabric\'>f</a>", { headers: { "content-type": "text/html" } }) };',
};
const answer = (more) => `export default { fetch: () => new Response("/_fabric"), ${more} };`;
for (const [name, files, level, words] of [
  ["a TypeScript file", { "more.ts": "x" }, "FAIL", /Plain \.js.*more\.ts/],
  ["a file that is too big", { "big.txt": "x".repeat(500_001) }, "FAIL", /500 KB.*big\.txt/],
  ["a binary file", { "a.png": Buffer.from([137, 80, 78, 71, 255]) }, "FAIL", /UTF-8.*a\.png/],
  ["an import that isn't there", { "index.js": `import "./none.js"; ${good["index.js"]}` }, "FAIL", /Import target exists/],
  ["a package", { "index.js": `import "lodash"; ${good["index.js"]}` }, "FAIL", /Valid import/],
  ["an import from outside", { "index.js": `import "../../x.js"; ${good["index.js"]}` }, "FAIL", /Valid import/],
  ["cookies", { "client.js": "document.cookie = 'a=1';" }, "FAIL", /document\.cookie/],
  ["session storage", { "client.js": "sessionStorage.clear();" }, "FAIL", /sessionStorage/],
  ["a service worker", { "client.js": "navigator.serviceWorker.register('x');" }, "FAIL", /serviceWorker/],
  ["what belongs to one person", { "more.js": "export const x = (store) => store.get('~people/1');" }, "FAIL", /Reserved store prefix/],
  ["a request to elsewhere", { "more.js": "export const x = () => fetch('https://example.com/');" }, "WARN", /outbound fetch/],
  ["an address from the root", { "page.html": "<head></head><a href='/list'>x</a>" }, "WARN", /Relative URLs.*\/list/],
  ["no way to the kernel", { "index.js": "export default { fetch: () => new Response('x') };" }, "WARN", /App links to/],
  ["no fetch", { "index.js": "export default {}; // /_fabric" }, "FAIL", /default-exports/],
  ["an app that throws", { "index.js": "export default { fetch() { throw new Error('/_fabric broke'); } };" }, "FAIL", /smoke test.*broke/],
  [
    "an app that fails",
    { "index.js": "export default { fetch: (request, { user }) => new Response('/_fabric', { status: user ? 200 : 500 }) };" },
    "FAIL",
    /healthy Response/,
  ],
  ["private data in share()", { "index.js": answer("share: () => ({ '~people/1': 1 })") }, "FAIL", /share\(\) omits/],
  ["share() that throws", { "index.js": answer("share() { throw new Error('no'); }") }, "FAIL", /share\(\) succeeds/],
  ["seed() that throws", { "index.js": answer("seed() { throw new Error('no'); }") }, "FAIL", /seed\(\)/],
  ["about() that throws", { "index.js": answer("about() { throw new Error('no'); }") }, "FAIL", /about\(\)/],
  ["forget() that throws", { "index.js": answer("forget() { throw new Error('no'); }") }, "FAIL", /forget\(\)/],
])
  test(`validate-app notices ${name}`, async (t) => {
    const at = folder(t);
    for (const [path, body] of Object.entries({ ...good, ...files })) writeFileSync(join(at, path), body);
    const { checks, ok } = await validateApp({ appDir: at, repo: false }),
      wrong = checks.filter((check) => check.level !== "PASS");
    assert.ok(
      wrong.some((check) => check.level === level && words.test(`${check.message}: ${check.detail}`)),
      JSON.stringify(wrong),
    );
    assert.equal(ok, level === "WARN");
    assert.equal(wrong.length, 1, `only that: ${JSON.stringify(wrong)}`);
  });

test("validate-app notices settings that open a site up", async (t) => {
  const real = readFileSync("wrangler.jsonc", "utf8"),
    at = folder(t);
  mkdirSync(join(at, "app"));
  writeFileSync(join(at, "app/index.js"), good["index.js"]);
  writeFileSync(join(at, "AGENTS.md"), "x");
  const script = `import { validateApp } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "scripts/validate-app.mjs")).href)}; console.log(JSON.stringify((await validateApp()).checks.filter((c) => c.level !== "PASS")));`;
  for (const [from, to, words] of [
    ['"preview_urls": false', '"preview_urls": true', /preview_urls/],
    ['"name": "KERNEL"', '"name": "OTHER"', /KERNEL/],
    ['"binding": "LOADER"', '"binding": "OTHER"', /LOADER/],
    ['"keep_vars": true', '"vars": { "APP_SANDBOX": "off" }', /APP_SANDBOX/],
    ['"workers_dev": true,', '"workers_dev": true,,', /valid JSONC/],
  ]) {
    assert.ok(real.includes(from), from);
    writeFileSync(join(at, "wrangler.jsonc"), real.replace(from, to));
    const { stdout, stderr } = run(["--input-type=module", "-e", script], { cwd: at });
    const wrong = JSON.parse(stdout || JSON.stringify([stderr]));
    assert.equal(wrong.length, 1, JSON.stringify(wrong));
    assert.match(wrong[0].message, words);
  }
});

// A site that follows the rules, as far as check-site looks. Each case then breaks one answer of it.
const sha = (text) => createHash("sha256").update(text).digest("hex");
const answers = () => {
  const text = { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" },
    json = { "content-type": "application/json", vary: "Accept", "access-control-allow-origin": "*" };
  const about = {
    app: "x",
    protocol: "https://fabric.stevekrouse.com/protocol",
    source: "/_fabric/source",
    data: "/_fabric/data",
    pullRequests: "/_fabric/prs",
    fork: "/_fabric/fork",
    inbox: "/_fabric/inbox",
    starterKit: { git: "/git", mcp: "/_fabric/mcp", agentPair: "/_fabric/pair", skill: "/_fabric/skill", try: "/_fabric/try" },
  };
  return {
    "GET /": [
      200,
      {
        "content-type": "text/html",
        link: '</_fabric>; rel="fabric"',
        "content-security-policy": "sandbox allow-scripts",
        "x-content-type-options": "nosniff",
      },
      '<head><base href="/"></head>',
    ],
    "GET / worker": [403, {}, ""],
    "GET /_fabric text": [200, text, "https://fabric.stevekrouse.com/protocol"],
    "GET /_fabric": [200, json, about],
    "GET /llms.txt": [200, text, "/_fabric"],
    "GET /_fabric/source": [200, json, { "README.md": sha("words") }],
    "GET /_fabric/source/README.md": [200, text, "words"],
    "GET /_fabric/source/.env": [200, text, "words"],
    "GET /_fabric/data": [200, json, {}],
    "GET /_fabric/prs": [200, json, []],
    "GET /_fabric/fork": [200, text, "x"],
    "GET /info/refs": [200, text, ""],
    "GET /git/HEAD": [200, text, "ref: refs/heads/main\n"],
    "GET /git/info/refs": [200, text, `${"a".repeat(40)}\trefs/heads/main\n`],
    "GET /_fabric/admin": [401, {}, ""],
    "POST /_fabric/admin/mcp": [401, {}, ""],
    "GET /_fabric/account/data": [401, {}, ""],
    "GET /_fabric/account/activity": [401, {}, ""],
    "POST /_fabric/mcp": [401, {}, ""],
    "GET /_fabric/pair": [200, { "content-type": "text/html" }, "x"],
    "GET /_fabric/skill": [200, text, "x"],
    "GET /_fabric/try": [200, {}, "x"],
    "GET /_fabric/try/start": [200, json, {}],
  };
};
test("check-site notices each rule that a site breaks", async (t) => {
  let site = answers();
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://x"),
      key = `${request.method} ${pathname}`;
    const [status, headers, body] = (request.headers["service-worker"] && site[`${key} worker`]) ||
      (request.headers.accept === "text/plain" && site[`${key} text`]) ||
      site[key] || [404, { "content-type": "application/json" }, { error: "No" }];
    response.writeHead(status, headers).end(typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const check = async () => (await checkSite(`http://127.0.0.1:${server.address().port}/`)).checks.filter((one) => one.level !== "PASS");
  assert.deepEqual(await check(), [], "the site as it should be");

  const without = (key, header) => (all) => {
      delete all[key][1][header];
    },
    status = (key, to) => (all) => {
      all[key][0] = to;
    },
    body = (key, to) => (all) => {
      all[key][2] = to;
    };
  for (const [breaks, level, words] of [
    [without("GET /", "link"), "FAIL", /says where \/_fabric is/],
    [without("GET /", "x-content-type-options"), "WARN", /nosniff/],
    [without("GET /", "content-security-policy"), "WARN", /sandbox CSP/],
    [
      (all) => {
        all["GET /"][1]["content-security-policy"] = "sandbox allow-scripts allow-same-origin";
      },
      "FAIL",
      /allow-same-origin/,
    ],
    [
      (all) => {
        all["GET /_fabric text"][1]["content-type"] = "text/html";
      },
      "FAIL",
      /plain words/,
    ],
    [body("GET /_fabric", "no"), "FAIL", /answers in JSON/],
    [without("GET /_fabric", "vary"), "WARN", /Accept/],
    [without("GET /_fabric", "access-control-allow-origin"), "WARN", /other sites/],
    [status("GET /llms.txt", 404), "WARN", /llms/],
    [
      (all) => {
        delete all["GET /_fabric"][2].source;
      },
      "FAIL",
      /where the source is/,
    ],
    [
      (all) => {
        delete all["GET /_fabric"][2].inbox;
      },
      "WARN",
      /inbox/,
    ],
    [body("GET /_fabric/source", { "README.md": "short" }), "FAIL", /map of paths/],
    [body("GET /_fabric/source", { "README.md": sha("words"), ".env": sha("words") }), "FAIL", /looks like a secret/],
    [body("GET /_fabric/source/README.md", "other"), "FAIL", /matches its hash/],
    [
      (all) => {
        all["GET /_fabric/source/README.md"][1]["content-type"] = "text/html";
      },
      "FAIL",
      /sent as text/,
    ],
    [without("GET /_fabric/source/README.md", "x-content-type-options"), "WARN", /sends nosniff/],
    [status("GET /_fabric/prs", 500), "FAIL", /pullRequests/],
    [body("GET /", "<head></head>"), "FAIL", /base href/],
    [status("GET / worker", 200), "FAIL", /Service worker/],
    [body("GET /_fabric/data", { "~people/1": 1 }), "FAIL", /~people/],
    [status("GET /info/refs", 500), "FAIL", /info\/refs/],
    [body("GET /git/HEAD", "x"), "FAIL", /HEAD/],
    [body("GET /git/info/refs", "x"), "FAIL", /refs\/heads\/main/],
    [status("GET /_fabric/admin", 200), "FAIL", /Owner page/],
    [status("POST /_fabric/admin/mcp", 200), "FAIL", /Owner MCP/],
    [status("GET /_fabric/account/data", 200), "FAIL", /data export/],
    [status("GET /_fabric/account/activity", 200), "FAIL", /activity/],
    [status("POST /_fabric/mcp", 200), "FAIL", /Contributor MCP/],
    [status("GET /_fabric/pair", 500), "FAIL", /pairing page/],
    [status("GET /_fabric/skill", 404), "FAIL", /SKILL/],
    [status("GET /_fabric/try/start", 500), "FAIL", /Browser fork/],
  ]) {
    site = answers();
    breaks(site);
    const wrong = await check();
    assert.ok(
      wrong.some((one) => one.level === level && words.test(one.message)),
      `${words}: ${JSON.stringify(wrong)}`,
    );
  }
});

test("a secret's name is noticed, and an example's isn't", () => {
  for (const bad of [".env", "a/.env.local", ".dev.vars", "app/.dev.vars.production", ".npmrc", "x/id_rsa", "id_rsa.old", "cert.pem", "server.key"])
    assert.ok(SECRET_PATH_RE.test(bad), bad);
  for (const fine of [".env.example", ".dev.vars.example", "app/keys.js", "environment.txt", "monkey.js"]) assert.equal(SECRET_PATH_RE.test(fine), false, fine);
});
