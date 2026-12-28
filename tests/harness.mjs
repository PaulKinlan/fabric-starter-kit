// Integration-test fixtures. Each site has its own process, port and database.
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { needWrangler } from "../scripts/shared.mjs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const code = "a-setup-code-for-tests";
export const heading = (old, words) => [{ path: "app/page.html", old, new: words }];
export const session = (response) => response.headers.get("set-cookie").split(";")[0];
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ownApp = readdirSync("app", { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => `${entry.parentPath}/${entry.name}`)
  .map((path) => ({ path, new: readFileSync(path, "utf8") }));
export const isBlank = existsSync("app/copy.txt");
const root = fileURLToPath(new URL("..", import.meta.url));
const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer()
      .once("error", reject)
      .listen(0, "127.0.0.1", () => {
        const { port } = server.address();
        server.close(() => resolve(port));
      });
  });

// A failed start includes Wrangler's own explanation. A port taken between
// allocation and listen is retried, which keeps parallel test files safe.
export async function startSite(options = {}) {
  for (let left = 3; ; left--) {
    try {
      return await start(options);
    } catch (error) {
      if (!left || !/address already in use/i.test(error.message)) throw error;
    }
  }
}

async function start({ vars = {}, app = "examples/garden", folder = mkdtempSync(join(tmpdir(), "fabric-")) }) {
  const port = await freePort(),
    site = `http://localhost:${port}`;
  const settings = { SETUP_CODE: code, ...(typeof vars === "function" ? vars(port) : vars) };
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
      cwd: root,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, APP_FOLDER: app, WRANGLER_SEND_METRICS: "false" },
    },
  );
  let output = "",
    ended = null;
  for (const stream of [server.stdout, server.stderr])
    stream.on("data", (part) => {
      output = (output + part).slice(-4000);
    });
  server.on("exit", (status, signal) => {
    ended = signal ?? status;
  });
  const stop = () => {
    if (ended === null)
      try {
        process.kill(-server.pid);
      } catch {
        /* already stopped */
      }
  };
  process.once("exit", stop);
  for (const deadline = Date.now() + 90_000; Date.now() < deadline && ended === null; ) {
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
  throw new Error(`wrangler dev didn't start${ended === null ? " in 90 seconds" : `, and ended with ${ended}`}:\n${output}`);
}

function visitor(site) {
  const get = (path, headers = {}) => fetch(site + path, { headers, redirect: "manual" });
  const post = (path, body, headers = {}) =>
    fetch(site + path, {
      method: "POST",
      redirect: "manual",
      headers,
      body: typeof body === "string" || body instanceof URLSearchParams || body instanceof FormData || body instanceof Buffer ? body : JSON.stringify(body),
    });
  const live = async () => Number((await (await get("/_fabric", { accept: "application/json" })).json()).version);
  const pull = async (id) => (await get(`/_fabric/pull-requests/${id}`)).json();
  const offer = async (changes, note = "A test", base = 1) => (await post("/_fabric/pull-requests", { note, base, changes })).json();
  const accountPost = (step, body, headers = {}) => post(`/_fabric/account/${step}`, body, { origin: site, "content-type": "application/json", ...headers });
  const form = async (cookie) => {
    const html = await (await get("/", { cookie })).text();
    return /name="fabric-ticket" value="([0-9a-f]{64})"/.exec(html)?.[1] ?? /request\.headers\.set\("fabric-ticket",\s*"([0-9a-f]{64})"\)/.exec(html)?.[1];
  };
  const plant = (cookie, ticket) => post("/plant", new URLSearchParams(ticket ? { "fabric-ticket": ticket } : {}), { cookie, origin: "null" });
  const tool = async (first, second = {}, third) => {
    // Both site.tool(name, args, key) and site.tool(key, name, args) are in use.
    const keyFirst = typeof second === "string",
      key = keyFirst ? first : third,
      name = keyFirst ? second : first,
      args = keyFirst ? (third ?? {}) : second;
    const { result } = await (
      await post(
        "/_fabric/admin/mcp",
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        { authorization: `Bearer ${key}`, "content-type": "application/json" },
      )
    ).json();
    return { ...result, text: result.content[0].text };
  };
  const setUp = async (name = "Pat", key = makePasskey(site)) => {
    const { options, id } = await (await post("/_fabric/admin/sign-in/new-options", { code, name }, { origin: site })).json();
    return ownerOf(await post("/_fabric/admin/sign-in/new", { code, id, response: key.created(options.challenge) }, { origin: site }), key);
  };
  const enter = async (key) => {
    const { options, id } = await (await post("/_fabric/admin/sign-in/options", {}, { origin: site })).json();
    return ownerOf(await post("/_fabric/admin/sign-in/check", { id, response: key.signed(options.challenge) }, { origin: site }), key);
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
      step: (step, body = {}) => accountPost(step, body, { cookie: accountCookie }),
    };
  };
  const makeAgent = async (admin, name = "Pat's agent") => {
    const page = await admin.form("agent", { name });
    return /fabric_[\w-]+/.exec(await page.text())[0];
  };
  const makeAccount = async (name, key = makePasskey(site), network = "127.0.0.1") => {
    const headers = { origin: site, "cf-connecting-ip": network };
    const { options, id } = await (await post("/_fabric/account/new-options", { name }, headers)).json();
    const made = await post("/_fabric/account/new", { id, response: key.created(options.challenge) }, headers);
    if (made.status !== 200) throw new Error(`No account: ${await made.text()}`);
    const cookie = made.headers.get("set-cookie").split(";")[0];
    const { account } = await (await get("/_fabric/account/data", { cookie })).json();
    return { ...account, cookie, key, step: (step, body = {}) => accountPost(step, body, { cookie }) };
  };
  return {
    get,
    post,
    live,
    pull,
    offer,
    accountPost,
    form,
    plant,
    tool,
    setUp,
    enter,
    makeAgent,
    makeAccount,
    makePasskey: (rpId) => makePasskey(site, rpId),
  };
}

// Passkeys in software: what a phone would answer.
export const sha = (data) => createHash("sha256").update(data).digest();
export const b64 = (data) => Buffer.from(data).toString("base64url");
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
