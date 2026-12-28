// A site of its own for a test file: `wrangler dev` with an empty database, and what a visitor or an owner does with it.
// Not a test itself. Each file that starts one can run alone, and next to the others.
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { needWrangler } from "../scripts/shared.mjs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const code = "a-setup-code-for-tests";
const freePort = () =>
  new Promise((resolve, no) => {
    const server = createServer()
      .once("error", no)
      .listen(0, "127.0.0.1", () => {
        const { port } = server.address();
        server.close(() => resolve(port));
      });
  });

// `vars` are the settings that a site has in Cloudflare. What the server said is in the error when it doesn't start.
// They all build kernel/source.ts, so those that run at the same time have to have the same `app`.
export async function startSite(options = {}) {
  // Between finding a port and using it, another test file can take it. Then this looks for another one.
  for (let more = 3; ; more--)
    try {
      return await start(options);
    } catch (error) {
      if (!more || !/address already in use/i.test(error.message)) throw error;
    }
}
async function start({ vars = {}, app = "examples/garden", folder = mkdtempSync(join(tmpdir(), "fabric-")) }) {
  const port = await freePort(),
    site = `http://localhost:${port}`,
    settings = { SETUP_CODE: code, ...(typeof vars === "function" ? vars(port) : vars) };
  const server = spawn(
    process.execPath,
    [
      needWrangler(),
      "dev",
      "--port",
      String(port),
      "--inspector-port",
      String(await freePort()),
      "--persist-to",
      folder,
      ...Object.entries(settings).flatMap(([name, value]) => ["--var", `${name}:${value}`]),
      "--show-interactive-dev-session=false",
    ],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, APP_FOLDER: app, WRANGLER_SEND_METRICS: "false" },
    },
  );
  let said = "",
    ended = null;
  for (const stream of [server.stdout, server.stderr])
    stream.on("data", (part) => {
      said = (said + part).slice(-4000);
    });
  server.on("exit", (status, signal) => {
    ended = signal ?? status;
  });
  const stop = () => {
    if (ended === null)
      try {
        process.kill(-server.pid);
      } catch {
        /* the server has already left */
      }
  };
  process.once("exit", stop); // A test that fails early leaves no server behind.
  for (const end = Date.now() + 90_000; Date.now() < end && ended === null;) {
    if (
      await fetch(`${site}/_fabric`, { signal: AbortSignal.timeout(5000) }).then(
        (answer) => answer.ok,
        () => false,
      )
    )
      return { site, port, folder, stop, ...visitor(site) };
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  stop();
  throw new Error(`wrangler dev didn't start${ended === null ? " in 90 seconds" : `, and ended with ${ended}`}:\n${said}`);
}

const visitor = (site) => {
  const get = (path, headers = {}) => fetch(site + path, { headers, redirect: "manual" });
  const post = (path, body, headers = {}) =>
    fetch(site + path, {
      method: "POST",
      redirect: "manual",
      headers,
      body: typeof body === "string" || body instanceof URLSearchParams ? body : JSON.stringify(body),
    });
  // Account creation is limited by network, so whoever makes many says a different one each time.
  const makeAccount = async (name, key = makePasskey(site), network = "127.0.0.1") => {
    const headers = { origin: site, "cf-connecting-ip": network };
    const { options, id } = await (await post("/_fabric/account/new-options", { name }, headers)).json();
    const made = await post("/_fabric/account/new", { id, response: key.created(options.challenge) }, headers);
    if (made.status !== 200) throw new Error(`No account: ${await made.text()}`);
    const cookie = made.headers.get("set-cookie").split(";")[0],
      { account } = await (await get("/_fabric/account/data", { cookie })).json();
    return { ...account, cookie, key, step: (step, body = {}) => post(`/_fabric/account/${step}`, body, { cookie, origin: site }) };
  };
  // Signs in at /_fabric/admin, or says why not.
  const enter = async (key) => {
    const { options, id } = await (await post("/_fabric/admin/sign-in/options", {}, { origin: site })).json();
    return ownerOf(await post("/_fabric/admin/sign-in/check", { id, response: key.signed(options.challenge) }, { origin: site }), key);
  };
  const setUp = async (name = "Pat", key = makePasskey(site)) => {
    const { options, id } = await (await post("/_fabric/admin/sign-in/new-options", { code, name }, { origin: site })).json();
    return ownerOf(await post("/_fabric/admin/sign-in/new", { code, id, response: key.created(options.challenge) }, { origin: site }), key);
  };
  const ownerOf = (answer, key) => {
    const cookies = answer.headers.getSetCookie(),
      named = (name) => cookies.find((one) => one.startsWith(`${name}=`))?.split(";")[0];
    const cookie = named("fabric_session"),
      accountCookie = named("fabric_account");
    return {
      status: answer.status,
      key,
      cookie,
      accountCookie,
      page: async () => (await get("/_fabric/admin", { cookie })).text(),
      form: (action, fields) => post(`/_fabric/admin/${action}`, new URLSearchParams(fields), { cookie, origin: site }),
      publish: (changes, base, note = "A test") => post("/_fabric/admin/publish", { base, note, changes }, { cookie, origin: site }),
      step: (step, body = {}) => post(`/_fabric/account/${step}`, body, { cookie: accountCookie, origin: site }),
    };
  };
  const tool = async (key, name, args = {}) => {
    const { result } = await (
      await post(
        "/_fabric/admin/mcp",
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        { authorization: `Bearer ${key}`, "content-type": "application/json" },
      )
    ).json();
    return { ...result, text: result.content[0].text };
  };
  return {
    get,
    post,
    makeAccount,
    enter,
    setUp,
    tool,
    makePasskey: (rpId) => makePasskey(site, rpId),
    live: async () => Number((await (await get("/_fabric", { accept: "application/json" })).json()).version),
    pull: async (id) => (await get(`/_fabric/pull-requests/${id}`)).json(),
  };
};

// Passkeys in software: what a phone would answer.
export const sha = (data) => createHash("sha256").update(data).digest(),
  b64 = (data) => Buffer.from(data).toString("base64url");
export function makePasskey(site, rpId = "localhost") {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" }),
    credential = randomBytes(16);
  const said = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin: site, crossOrigin: false }));
  const created = (challenge) => {
    const { x, y } = publicKey.export({ format: "jwk" });
    const cose = Buffer.concat([
      Buffer.from("a5010203262001215820", "hex"),
      Buffer.from(x, "base64url"),
      Buffer.from("225820", "hex"),
      Buffer.from(y, "base64url"),
    ]);
    const data = Buffer.concat([sha(rpId), Buffer.from([0x45, 0, 0, 0, 0]), Buffer.alloc(16), Buffer.from([0, 16]), credential, cose]);
    const attestation = Buffer.concat([Buffer.from("a363666d74646e6f6e656761747453746d74a0686175746844617461", "hex"), Buffer.from([0x58, data.length]), data]);
    return {
      id: b64(credential),
      rawId: b64(credential),
      type: "public-key",
      clientExtensionResults: {},
      response: { clientDataJSON: b64(said("webauthn.create", challenge)), attestationObject: b64(attestation) },
    };
  };
  let counter = 0;
  const signed = (challenge) => {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(++counter, 0);
    const data = Buffer.concat([sha(rpId), Buffer.from([0x05]), count]),
      client = said("webauthn.get", challenge);
    return {
      id: b64(credential),
      rawId: b64(credential),
      type: "public-key",
      clientExtensionResults: {},
      response: { clientDataJSON: b64(client), authenticatorData: b64(data), signature: b64(sign("sha256", Buffer.concat([data, sha(client)]), privateKey)) },
    };
  };
  return { id: b64(credential), created, signed };
}
