// The files that browsers run. These tests need no server: they read each file, and run the parts that have no page in them.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { backTo, isAppPath, LONGEST_LINK, pack, unpack, withBundle } from "../kernel/browser/links.js";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("every script that a browser gets can be read", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "scripts-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const scripts = readdirSync(new URL("../kernel/browser", import.meta.url))
    .filter((name) => name.endsWith(".js"))
    .map((name) => [name, read(`kernel/browser/${name}`)]);
  scripts.push(["copy.txt", read("app/copy.txt")]);
  for (const page of ["kernel/browser/fork.html", "app/page.html", "examples/garden/page.html"])
    for (const [, code] of read(page).matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)) scripts.push([page.replaceAll("/", "-"), code]);
  assert.ok(scripts.some(([name]) => name === "kernel-browser-fork.html"));
  scripts.forEach(([name, code], i) => {
    const path = join(folder, `${i}-${name}.mjs`);
    writeFileSync(path, code);
    assert.doesNotThrow(() => execFileSync(process.execPath, ["--check", path], { stdio: "pipe" }), name);
  });
});

test("what a fork puts into its pages uses nothing from outside itself", () => {
  // It is sent as text, so a name from the rest of fork.html would be missing there. Such a name is only noticed when someone clicks.
  const [, code] = /<script type="module">([\s\S]*)<\/script>/.exec(read("kernel/browser/fork.html")),
    start = code.indexOf("const inPage = "),
    body = code.slice(start, code.indexOf("\n};\n", start));
  assert.ok(start > 0 && body.length > 1000);
  const without = code.slice(0, start) + code.slice(start + body.length),
    outer = [...without.matchAll(/^(?:const|let) (\w+) =/gm)].map(([, name]) => name);
  for (const name of outer)
    if (new RegExp(`(?<![.\\w])${name}\\(`).test(body)) assert.match(body, new RegExp(`const ${name} =`), `${name} is used in the page but made outside it`);
});

test("someone who signed in stays on this site", () => {
  const site = "https://kit.example";
  for (const good of ["/", "/_fabric/try#fork=x", "/_fabric/account?claim=1"]) assert.equal(backTo(good, site), good);
  for (const bad of [
    "//evil.example",
    "/\\evil.example",
    "/\t/evil.example",
    "/\n/evil.example",
    "\t//evil.example",
    "https://evil.example/",
    "javascript:alert(1)",
    "https://kit.example.evil.example/",
    "http://kit.example/",
    "data:text/html,x",
    "https://[",
  ]) {
    assert.equal(new URL(backTo(bad, site), site).origin, site, JSON.stringify(bad));
  }
});

test("a link to a fork can't unpack without end or bring in other files", async () => {
  const changes = { "app/index.js": "export default {}; // é", "app/old.txt": null };
  assert.deepEqual(await unpack(await pack(changes)), changes);
  const bomb = deflateRawSync(Buffer.alloc(50_000_000, 32)).toString("base64url");
  assert.ok(bomb.length < 100_000);
  await assert.rejects(unpack(bomb), /holds too much/);
  await assert.rejects(unpack("A".repeat(LONGEST_LINK + 1)), /holds too much/);
  for (const broken of ["", "%%%", "AAAA", deflateRawSync("{").toString("base64url")]) await assert.rejects(unpack(broken), /broken/, broken);

  for (const bad of [
    "kernel/worker.ts",
    "wrangler.jsonc",
    "app",
    "app/",
    "app//x",
    "app/../x",
    "app/./x",
    "app/.env",
    "app/a\\b",
    "__proto__",
    "/app/x",
    7,
    null,
  ])
    assert.equal(isAppPath(bad), false, String(bad));
  for (const good of ["app/index.js", "app/parts/a..b.txt"]) assert.ok(isAppPath(good), good);
});

test("a bundle changes files in app/, and nothing when a part of it is wrong", () => {
  const files = { "app/index.js": "one two", "app/old.txt": "x" };
  assert.deepEqual(withBundle(files, { "app/new.txt": "n", "app/old.txt": null, note: "words", "wrangler.jsonc": "{}" }).files, {
    "app/index.js": "one two",
    "app/new.txt": "n",
  });
  assert.deepEqual(withBundle(files, { note: "Three", changes: [{ path: "app/index.js", old: "two", new: "$&" }] }), {
    files: { ...files, "app/index.js": "one $&" },
    applied: 1,
    note: "Three",
  });
  for (const bad of [
    null,
    [],
    "x",
    {},
    { changes: [] },
    { changes: [null] },
    { changes: [{ path: "kernel/worker.ts", new: "x" }] },
    { changes: [{ path: "app/index.js", new: 7 }] },
    { changes: [{ path: "app/index.js", old: "three", new: "x" }] },
    JSON.parse('{"__proto__": {"app/x": "y"}}'),
    { "app/../kernel/worker.ts": "x" },
    { "app/index.js": {} },
  ]) {
    assert.throws(() => withBundle(files, bad), Error, JSON.stringify(bad));
  }
  assert.deepEqual(files, { "app/index.js": "one two", "app/old.txt": "x" });
});
