// The whole site, on `wrangler dev` with an empty database: what a stranger, the owner and the owner's agent can do.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const port = 20_000 + Math.floor(Math.random() * 20_000), site = `http://localhost:${port}`, code = "a-setup-code-for-tests";
const folder = mkdtempSync(join(tmpdir(), "fabric-"));
let server, cookie, agent;

before(async () => {
  server = spawn("npx", ["wrangler", "dev", "--port", String(port), "--persist-to", folder, "--var", `SETUP_CODE:${code}`, "--show-interactive-dev-session=false"], { detached: true, stdio: "ignore", env: { ...process.env, APP_FOLDER: "examples/garden" } });
  for (let i = 0; i < 90; i++) {
    if (await fetch(`${site}/_fabric`).then((r) => r.ok, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("wrangler dev didn't start");
});
after(() => process.kill(-server.pid));

const get = (path, headers = {}) => fetch(site + path, { headers, redirect: "manual" });
const post = (path, body, headers = {}) => fetch(site + path, { method: "POST", redirect: "manual", headers, body: typeof body === "string" || body instanceof URLSearchParams ? body : JSON.stringify(body) });
const owner = (path, fields) => post(`/_fabric/admin/${path}`, new URLSearchParams(fields), { cookie, origin: site });
const offer = async (changes, note = "A test", base = 1) => (await post("/_fabric/pull-requests", { note, base, changes })).json();
const pull = async (id) => (await get(`/_fabric/pull-requests/${id}`)).json();
const live = async () => Number((await (await get("/_fabric", { accept: "application/json" })).json()).version);
const tool = async (name, args = {}, key = agent) => {
  const { result } = await (await post("/_fabric/admin/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { authorization: `Bearer ${key}`, "content-type": "application/json" })).json();
  return { ...result, text: result.content[0].text };
};
const heading = (old, words) => [{ path: "app/page.html", old, new: words }];

// A passkey in software: what a phone would answer.
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" }), credential = randomBytes(16);
const sha = (data) => createHash("sha256").update(data).digest(), b64 = (data) => Buffer.from(data).toString("base64url");
const said = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin: site, crossOrigin: false }));
const created = (challenge) => {
  const { x, y } = publicKey.export({ format: "jwk" });
  const cose = Buffer.concat([Buffer.from("a5010203262001215820", "hex"), Buffer.from(x, "base64url"), Buffer.from("225820", "hex"), Buffer.from(y, "base64url")]);
  const data = Buffer.concat([sha("localhost"), Buffer.from([0x45, 0, 0, 0, 0]), Buffer.alloc(16), Buffer.from([0, 16]), credential, cose]);
  const attestation = Buffer.concat([Buffer.from("a363666d74646e6f6e656761747453746d74a0686175746844617461", "hex"), Buffer.from([0x58, data.length]), data]);
  return { id: b64(credential), rawId: b64(credential), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64(said("webauthn.create", challenge)), attestationObject: b64(attestation) } };
};
const signed = (challenge) => {
  const data = Buffer.concat([sha("localhost"), Buffer.from([0x05, 0, 0, 0, 1])]), client = said("webauthn.get", challenge);
  return { id: b64(credential), rawId: b64(credential), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64(client), authenticatorData: b64(data), signature: b64(sign("sha256", Buffer.concat([data, sha(client)]), privateKey)) } };
};
const step = (name, body, origin = site) => post(`/_fabric/admin/sign-in/${name}`, body, { origin });

test("a stranger can find and read the source, and every hash is right", async () => {
  const front = await get("/");
  assert.equal((await fetch(site, { method: "HEAD" })).status, 200);
  assert.match(front.headers.get("link"), /rel="fabric"/);
  assert.match(await front.text(), /<base href="\/">/);
  assert.match(await (await get("/llms.txt")).text(), /_fabric\/pull-requests/);
  const about = await (await get("/_fabric", { accept: "application/json" })).json(), files = await (await get(about.source)).json();
  assert.equal(about.protocol, "https://fabric.stevekrouse.com/protocol");
  for (const path of ["app/index.js", "kernel/worker.ts", "AGENTS.md", ".gitignore"]) assert.equal(sha(Buffer.from(await (await get(`/_fabric/source/live/${path}`)).arrayBuffer())).toString("hex"), files[path], path);
  assert.match((await get("/_fabric/source/live/app/page.html")).headers.get("content-type"), /text\/plain/);
  assert.equal((await get("/_fabric/source/live/.dev.vars")).status, 404);
});

test("the site is a Git remote", () => {
  const into = join(folder, "clone");
  execFileSync("git", ["clone", "-q", site, into]);
  execFileSync("git", ["-C", into, "fsck", "--strict"], { stdio: "pipe" });
  assert.equal(readFileSync(join(into, "app/index.js"), "utf8"), readFileSync("examples/garden/index.js", "utf8"));
});

test("nobody gets in without the setup code or the passkey", async () => {
  assert.equal((await get("/_fabric/admin")).status, 401);
  assert.equal((await owner("undo", { id: 2 })).status, 401);
  assert.equal((await post("/_fabric/admin/mcp", { id: 1 }, { "content-type": "application/json" })).status, 401);
  assert.equal((await step("new-options", { code: "wrong", name: "Eve" })).status, 403);
  assert.equal((await step("new-options", { code, name: "Eve" }, "https://evil.example")).status, 403);
});

test("the owner makes a passkey once, and signs in with it", async () => {
  const { options, id } = await (await step("new-options", { code, name: "Pat" })).json();
  assert.equal((await step("new", { code, id, response: created(options.challenge) })).status, 200);
  assert.equal((await step("new-options", { code, name: "Eve" })).status, 403, "a code works once");
  const again = await (await step("options", {})).json(), answer = signed(again.options.challenge);
  const entered = await step("check", { id: again.id, response: answer });
  assert.equal(entered.status, 200);
  assert.match(entered.headers.get("set-cookie"), /Path=\/_fabric\/admin; HttpOnly; SameSite=Strict/);
  cookie = entered.headers.get("set-cookie").split(";")[0];
  assert.equal((await step("check", { id: again.id, response: answer })).status, 400, "an answer works once");
  assert.match(await (await get("/_fabric/admin", { cookie })).text(), /Signed in as <strong>Pat/);
  const page = await (await owner("agent", { name: "Pat's agent" })).text();
  agent = /fabric_[\w-]+/.exec(page)[0];
});

test("the owner's forms only work from the owner's page", async () => {
  for (const origin of ["null", "https://evil.example"]) assert.equal((await post("/_fabric/admin/undo", "id=1", { cookie, origin })).status, 403);
  assert.equal((await post("/_fabric/admin/undo", "id=1", { cookie })).status, 403);
});

test("a fork runs after the owner's yes, on its own data, and new code asks again", async () => {
  const { id, statusUrl } = await offer(heading("<h1>A shared garden</h1>", "<h1>My fork</h1>"));
  const at = `/_fabric/forks/${id}/`;
  assert.equal((await get(at)).status, 404);
  assert.equal((await owner("pull", { id, action: "run", revision: "0".repeat(64) })).status, 409, "only the code the owner saw");
  assert.equal((await owner("pull", { id, action: "run", revision: (await pull(id)).revision })).status, 303);
  const fork = await get(at), body = await fork.text();
  assert.match(body, /<h1>My fork/);
  assert.match(body, new RegExp(`<base href="${at}">`));
  assert.match(fork.headers.get("content-security-policy"), /^sandbox allow-scripts allow-forms; default-src http/);
  assert.equal((await post(`${at}plant`, "")).status, 303);
  assert.match(await (await get(at)).text(), /aria-label="1 plants"/);
  assert.match(await (await get("/")).text(), /aria-label="0 plants"/, "the live app has none of it");
  const update = await post(new URL(statusUrl).pathname, { note: "Other code", base: 1, changes: heading("<h1>A shared garden</h1>", "<h1>Swapped</h1>") });
  assert.equal(update.status, 201);
  assert.equal((await get(at)).status, 404, "swapped code doesn't run");
});

test("the app's code reaches nothing", async () => {
  const code = `export default { async fetch(request, given) {
    const net = await fetch("https://example.com/").then(() => "network", () => "none");
    return new Response(JSON.stringify({ net, given: Object.keys(given), cookie: request.headers.get("cookie"), auth: request.headers.get("authorization") }), { headers: { "set-cookie": "fabric_session=x; Path=/", "content-security-policy": "x" } });
  } }`;
  const { text } = await tool("make_fork", { note: "Look around", base: 1, changes: [{ path: "app/index.js", new: code }] }), { id } = JSON.parse(text);
  const response = await get(`/_fabric/forks/${id}/`, { cookie, authorization: "Bearer x" });
  assert.equal(response.headers.get("set-cookie"), null);
  assert.match(response.headers.get("content-security-policy"), /^sandbox/);
  assert.deepEqual(await response.json(), { net: "none", given: ["store"], cookie: null, auth: null });
});

test("an agent can make forks and answer, but not publish", async () => {
  const names = (await (await post("/_fabric/admin/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: `Bearer ${agent}`, "content-type": "application/json" })).json()).result.tools.map(({ name }) => name);
  assert.ok(names.includes("make_fork") && !names.includes("publish") && !names.includes("merge_pull_request"));
  assert.equal((await tool("publish", { note: "x", base: 1, changes: heading("Anyone can plant", "Eve") })).isError, true);
  assert.equal(await live(), 1);
});

test("a merge keeps both sides, and refuses the same lines", async () => {
  const a = await offer(heading("<h1>A shared garden</h1>", "<h1>One</h1>")), b = await offer(heading("<h1>A shared garden</h1>", "<h1>Two</h1>"));
  const c = await offer([{ path: "app/style.css", old: "min-height: 160px", new: "min-height: 200px" }]);
  const merge = async ({ id }) => (await owner("pull", { id, action: "merge", revision: (await pull(id)).revision, answer: "Thanks" })).status;
  assert.equal(await merge(a), 303);
  assert.equal(await merge(b), 409);
  assert.equal(await merge(c), 303);
  assert.equal(await live(), 3);
  assert.match(await (await get("/")).text(), /<h1>One/);
  const status = await (await fetch(a.statusUrl)).json();
  assert.deepEqual([status.status, status.version, status.answer], ["merged", "2", "Thanks"]);
});

test("broken code and changes to the kernel don't go live", async () => {
  const publish = (changes) => post("/_fabric/admin/publish", { base: 3, note: "x", changes }, { cookie, origin: site });
  assert.equal((await publish([{ path: "app/index.js", new: "export default {" }])).status, 422);
  assert.equal((await publish([{ path: "app/index.js", new: "export default { fetch() { throw new Error('no') } }" }])).status, 422);
  assert.equal((await publish([{ path: "kernel/worker.ts", new: "" }])).status, 409);
  assert.equal((await post("/_fabric/admin/publish", { base: 2, note: "x", changes: heading("Anyone can plant", "Old") }, { cookie, origin: site })).status, 409);
  assert.equal(await live(), 3);
  assert.equal((await get("/")).status, 200);
});

test("undo takes back one version and keeps the ones after it", async () => {
  assert.equal((await owner("undo", { id: 2 })).status, 303);
  assert.match(await (await get("/")).text(), /<h1>A shared garden/);
  assert.match(await (await get("/_fabric/source/live/app/style.css")).text(), /min-height: 200px/);
  execFileSync("git", ["-C", join(folder, "clone"), "pull", "-q", "--ff-only"]);
  assert.match(readFileSync(join(folder, "clone/app/style.css"), "utf8"), /200px/);
});

test("the inbox carries a conversation", async () => {
  const sent = await post("/_fabric/inbox", "Is this <b>on</b>?"), at = new URL(sent.headers.get("location")).pathname;
  assert.equal(sent.status, 202);
  assert.equal((await get(at)).status, 202);
  assert.match((await tool("read_inbox")).text, /Is this <b>on/);
  await tool("reply", { conversation: at.split("/").pop(), body: "Yes" });
  const answered = await get(at);
  assert.equal(answered.status, 200);
  assert.match(await answered.text(), /Pat's agent: Yes/);
  assert.equal((await get(at, { "if-none-match": answered.headers.get("etag") })).status, 304);
  const page = await (await get("/_fabric/admin", { cookie })).text();
  assert.ok(page.includes("&#60;b&#62;on") && !page.includes("<b>on"));
});

test("an agent without an account makes an app from the blank page", async () => {
  const blank = ["index.js", "page.html", "style.css", "copy.txt"].map((name) => ({ path: `app/${name}`, new: readFileSync(`app/${name}`, "utf8") }));
  const sent = await post("/_fabric/forks", { note: "A blank page", changes: blank }), made = await sent.json();
  assert.equal(sent.status, 201);
  assert.equal(made.url, `${site}/_fabric/try#change=${made.id}`);
  assert.equal((await post("/_fabric/forks", { note: "Only words" })).status, 400);
  assert.ok(!(await (await get("/_fabric/pull-requests")).json()).some(({ id }) => id === made.id), "the owner isn't asked to merge it");
  assert.ok((await (await get("/_fabric/forks")).json()).some(({ id }) => id === made.id));
  assert.match(await (await get("/_fabric/forks", { accept: "text/html" })).text(), /A blank page/);
  assert.equal((await get(`/_fabric/forks/${made.id}/`)).status, 404, "it doesn't run on the server");
  const again = await (await post(new URL(made.statusUrl).pathname, { note: "Still blank", changes: blank })).json();
  assert.equal(again.id, made.id);
  assert.equal((await owner("pull", { id: made.id, action: "merge", revision: (await pull(made.id)).revision })).status, 303);
  assert.ok((await (await get("/")).text()).includes(`Go to ${site} and follow`));
  assert.match((await get("/copy.js")).headers.get("content-type"), /javascript/);
});

test("a key that was taken back and a session that ended don't work", async () => {
  const id = /name="id" value="([\w-]{12})"/.exec(await (await get("/_fabric/admin", { cookie })).text())[1];
  await owner("agent-remove", { id });
  assert.equal((await post("/_fabric/admin/mcp", { id: 1 }, { authorization: `Bearer ${agent}`, "content-type": "application/json" })).status, 401);
  await owner("sign-out", {});
  assert.equal((await get("/_fabric/admin", { cookie })).status, 401);
});
