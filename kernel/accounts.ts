// Accounts for visitors. An account is a name and one or more passkeys: no password, and no email address to look after.
//
// - The session cookie is only for the kernel. The app hears `user`, an id and a name, and nothing it could sign in with.
// - The app's pages are sandboxed, so browsers leave the cookie out of what they send. The kernel puts a ticket into the live app's own
//   pages instead, and takes it out again before the app sees the request. Another site can't read the ticket, so it can't act for anyone.
// - Forks never hear who someone is, because strangers wrote them.
// - The owner's sign-in is separate, in sign-in.ts. An account here can't do what the owner can.
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { readBody, readBytes, Refused, senderOf, sha256 } from "./core.ts";
import { browserOf } from "./reports.ts";
import type { Kernel } from "./store.ts";
import type { Env, ResolvedVisitorAgent, User } from "./types.ts";

type Store = DurableObjectStub<Kernel>;
const COOKIE = "fabric_account",
  MONTH = 30 * 86_400_000,
  MINUTES = 5 * 60_000;
export const TICKET = "fabric-ticket"; // The name of the header, and of the field in forms.
const BIGGEST_IMPORT = 20_000_000; // What goes to the store in one call can be 32 MB.
const ALLOWED_AGENT_SCOPES = new Set(["inbox", "forks", "pull-requests"]);

export const toText = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
export const toBytes = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
export const random = (size = 32) => toText(crypto.getRandomValues(new Uint8Array(size)));
export const confirmCode = () =>
  `CONF-${Array.from(crypto.getRandomValues(new Uint8Array(3)), (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase()}`;
export const humanClaimCode = () =>
  `FSK-${Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase()}`;
// Without a list an agent may do all three. With one it gets what the list says, so a list with a mistake in it gets nothing.
export const parseScopes = (value: unknown): string[] => {
  if (value === undefined || value === null) return [...ALLOWED_AGENT_SCOPES];
  if (!Array.isArray(value) || !value.length || !value.every((scope) => ALLOWED_AGENT_SCOPES.has(scope)))
    throw new Refused(400, `\`scopes\` is a list with some of: ${[...ALLOWED_AGENT_SCOPES].join(", ")}`);
  return [...new Set(value as string[])];
};
export async function resolveVisitorAgent(request: Request, store: Store): Promise<ResolvedVisitorAgent | null> {
  const token = /^Bearer (fsk_agent_[\w-]{20,200})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return null;
  return store.resolveVisitorAgentByHash(await sha256(token));
}

// --- One passkey at several addresses ---

// A passkey belongs to one host name for good. PASSKEY_HOME is that name when a site has more than one, and ADDRESSES are the others.
// Browsers ask the home which others may use its passkeys: https://www.w3.org/TR/webauthn-3/#sctn-related-origins
const cleanHost = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
const listed = (env: Env) => [...new Set((env.ADDRESSES ?? "").split(",").map(cleanHost).filter(Boolean))];
export function passkeysFor(url: URL, env: Env): { rpID: string; legacyRpID: string | null; origin: string } {
  const nativeRpID = url.hostname.toLowerCase();
  const home = cleanHost(env.PASSKEY_HOME ?? "");
  if (!home || home === nativeRpID) return { rpID: nativeRpID, legacyRpID: null, origin: url.origin };
  const allowed = listed(env);
  if (!allowed.includes(url.host.toLowerCase()) && !allowed.includes(nativeRpID)) {
    throw new Refused(403, `Passkeys for this site work at ${home}. To use them here too, its owner adds ${url.host} to ADDRESSES`);
  }
  return { rpID: nativeRpID, legacyRpID: home, origin: url.origin };
}
export const relatedOrigins = (env: Env): { origins: string[] } | null => {
  const home = cleanHost(env.PASSKEY_HOME ?? "");
  const hosts = home ? listed(env).filter((host) => host !== home) : [];
  return hosts.length ? { origins: hosts.map((host) => `https://${host}`) } : null;
};

// --- Who is asking ---

const cookieOf = (request: Request) =>
  request.headers
    .get("cookie")
    ?.split(/;\s*/)
    .find((part) => part.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);
const cookie = (value: string, url: URL, seconds: number) =>
  `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${url.protocol === "https:" ? "; Secure" : ""}`;
const ticketOf = (secret: string) => sha256(`ticket ${secret}`);

export async function startAccountSession(accountId: string, url: URL, store: Store): Promise<string> {
  const secret = random();
  await store.startSession(await ticketOf(secret), accountId, Date.now() + MONTH);
  return cookie(secret, url, MONTH / 1000);
}

// The ticket that the cookie stands for. Nobody has looked yet whether it is a session.
export async function cookieTicket(request: Request): Promise<string | null> {
  const secret = cookieOf(request);
  return secret ? ticketOf(secret) : null;
}

// For the account page. It is no proof that this site's own page sent the request.
export async function userOf(request: Request, store: Store): Promise<{ user: User; ticket: string } | null> {
  const secret = cookieOf(request);
  if (!secret) return null;
  const ticket = await ticketOf(secret),
    user = await store.sessionUser(ticket);
  return user && { user, ticket };
}

// The ticket out of a request to the app: a header from fetch(), or a field of a form. Gives the request without it.
export async function takeTicket(request: Request): Promise<{ request: Request; ticket: string | null }> {
  const sent = request.headers.get(TICKET),
    type = request.headers.get("content-type") ?? "";
  if (sent || !request.body || !/^(application\/x-www-form-urlencoded|multipart\/form-data)\b/i.test(type)) return { request, ticket: sent };
  const headers = new Headers(request.headers),
    again = (body: BodyInit) => new Request(request.url, { method: request.method, headers, body, redirect: "manual" });
  if (/^multipart/i.test(type)) {
    const bytes = await readBytes(request.body, 10_000_000);
    const form = await new Response(bytes, { headers: { "content-type": type } }).formData().catch(() => {
        throw new Refused(400, "That form can't be read");
      }),
      ticket = form.get(TICKET);
    form.delete(TICKET);
    headers.delete("content-type"); // It names the boundary of the old body.
    return { request: again(form), ticket: typeof ticket === "string" ? ticket : null };
  }
  const form = new URLSearchParams(await readBody(request, 10_000_000)),
    ticket = form.get(TICKET);
  form.delete(TICKET);
  return { request: again(form.toString()), ticket };
}

// --- /_fabric/account/<step>, for this site's own account page ---

export async function accountStep(step: string, request: Request, env: Env, store: Store): Promise<Response> {
  const url = new URL(request.url),
    at = passkeysFor(url, env),
    sender = senderOf(request.headers.get("cf-connecting-ip"));
  const json = (value: unknown, headers: HeadersInit = {}) => Response.json(value, { headers: { "cache-control": "no-store", ...headers } });
  const who = await userOf(request, store),
    me = () => {
      if (!who) throw new Refused(401, "Sign in first");
      return who;
    };
  const remember = async (value: object) => {
    const id = random();
    await store.putChallenge(`account:${id}`, JSON.stringify({ ...value, until: Date.now() + MINUTES }), Date.now() + MINUTES);
    return id;
  };
  const recall = async <T>(id: unknown) => {
    const kept = JSON.parse((await store.takeChallenge(`account:${String(id)}`)) ?? "null") as (T & { until: number }) | null;
    if (!kept || kept.until < Date.now()) throw new Refused(400, "That took too long. Start again");
    return kept;
  };
  const start = async (id: string, extra: Record<string, unknown> = {}) =>
    json({ ok: true, ...extra }, { "set-cookie": await startAccountSession(id, url, store) });
  const wrong = () => {
    throw new Refused(403, "That passkey didn't check out");
  };
  const unpack = <T>({ status, body }: { status: number; body: string }): T => {
    const value = JSON.parse(body);
    if (status >= 400) throw new Refused(status, value.error);
    return value;
  };
  const body = async () => {
    const raw = await readBody(request, 20_000);
    return (raw.trim() ? JSON.parse(raw) : {}) as Record<string, any>;
  };

  // Makes an account, or adds another passkey to the one that is signed in.
  // Always binds new passkeys natively to the current domain (at.rpID), never to PASSKEY_HOME.
  if (step === "new-options") {
    if (!(await store.tryLimit("account", sender, 20, 2000))) throw new Refused(429, "Too many tries. Wait a day");
    const input = await body(),
      name = who?.user.name ?? nameOf(input.name),
      id = who?.user.id ?? crypto.randomUUID();
    const label = labelOf(input.label, request.headers.get("user-agent"));
    const excludeCredentials = who
      ? (await store.passkeyListOf(id)).filter((pk) => (pk.rpId || (at.legacyRpID ?? at.rpID)) === at.rpID).map((pk) => ({ id: pk.id }))
      : [];
    const options = await generateRegistrationOptions({
      rpName: url.host,
      rpID: at.rpID,
      userName: name,
      userDisplayName: name,
      userID: new TextEncoder().encode(id),
      attestationType: "none",
      excludeCredentials,
      authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
    });
    return json({ options, id: await remember({ challenge: options.challenge, rpID: at.rpID, name, account: id, adding: Boolean(who), label }) });
  }
  if (step === "new") {
    const { id, response } = await body(),
      kept = await recall<{ challenge: string; rpID?: string; name: string; account: string; adding: boolean; label?: string }>(id);
    if (kept.adding && who?.user.id !== kept.account) throw new Refused(401, "Sign in first");
    const expectedRPID = kept.rpID || at.rpID;
    const { verified, registrationInfo } = await verifyRegistrationResponse({
      response: response as RegistrationResponseJSON,
      expectedChallenge: kept.challenge,
      expectedOrigin: at.origin,
      expectedRPID,
      requireUserVerification: false,
    }).catch(wrong);
    if (!verified || !registrationInfo) return wrong();
    const { credential } = registrationInfo;
    const saved = unpack<{ ok: true; passkey: { id: string; label: string; rpId: string; at: number; lastUsed: number | null } }>(
      await store.addPasskey(
        { id: kept.account, name: kept.name },
        {
          id: credential.id,
          publicKey: toText(credential.publicKey),
          counter: credential.counter,
          label: kept.label ?? labelOf("", request.headers.get("user-agent")),
          rpId: expectedRPID,
        },
        kept.adding,
      ),
    );
    return kept.adding ? json(saved) : start(kept.account, { rpId: expectedRPID });
  }
  if (step === "options") {
    if (!(await store.tryLimit("account-options", sender, 300, Infinity))) throw new Refused(429, "Too many tries. Wait a day");
    const input = await body();
    const chosenRpID = input.mode === "legacy" && at.legacyRpID ? at.legacyRpID : at.rpID;
    const options = await generateAuthenticationOptions({ rpID: chosenRpID, allowCredentials: [], userVerification: "preferred" });
    return json({ options, id: await remember({ challenge: options.challenge, rpID: chosenRpID }) });
  }
  if (step === "check") {
    if (!(await store.tryLimit("account-check", sender, 100, Infinity))) throw new Refused(429, "Too many tries. Wait a day");
    const { id, response } = await body(),
      kept = await recall<{ challenge: string; rpID?: string }>(id),
      credId = String(response?.id);
    const expectedRPID = kept.rpID || at.rpID;
    const key = await store.passkey(credId);
    if (!key) throw new Refused(403, "No account here has that passkey");
    const { verified, authenticationInfo } = await verifyAuthenticationResponse({
      response: response as AuthenticationResponseJSON,
      expectedChallenge: kept.challenge,
      expectedOrigin: at.origin,
      expectedRPID,
      requireUserVerification: false,
      credential: { id: key.id, publicKey: toBytes(key.publicKey), counter: key.counter },
    }).catch(wrong);
    if (!verified) return wrong();
    const extra = { rpId: expectedRPID, needsMigration: Boolean(at.legacyRpID && expectedRPID === at.legacyRpID) };
    await store.usedPasskey(key.id, authenticationInfo.newCounter, expectedRPID);
    return start(key.account, extra);
  }
  if (step === "claim-code") {
    const account = me().user;
    if (!(await store.tryLimit("claim-code", account.id, 30, 500))) throw new Refused(429, "Too many claim codes today. Wait a day");
    const input = await body(),
      claimCode = humanClaimCode();
    const result = unpack<{ expiresAt: number; scopes: string[] }>(
      await store.issueHumanClaimCode(account.id, await sha256(claimCode), parseScopes(input.scopes)),
    );
    return json({ claimCode, accountId: account.id, accountName: account.name, ...result });
  }
  if (step === "agent-approve") {
    const account = me().user,
      { claimId } = await body(),
      code = confirmCode();
    const result = unpack<{ agentName: string; scopes: string[]; expiresAt: number }>(
      await store.approveVisitorAgentClaim(String(claimId ?? ""), account.id, await sha256(code)),
    );
    return json({ code, ...result });
  }
  if (step === "agent-create") {
    const account = me().user,
      input = await body(),
      token = `fsk_agent_${random(32)}`;
    const result = unpack<{ agentId: string; agentName: string; scopes: string[] }>(
      await store.createVisitorAgentToken(account.id, String(input.name ?? ""), parseScopes(input.scopes), await sha256(token)),
    );
    return json({ ...result, token });
  }
  if (step === "agent-revoke") {
    const account = me().user,
      { agentId } = await body();
    return json(unpack(await store.revokeVisitorAgent(account.id, String(agentId ?? ""))));
  }
  if (step === "passkey-remove") {
    const { passkeyId } = await body();
    return json(unpack(await store.removePasskey(me().user.id, String(passkeyId ?? ""))));
  }
  if (step === "fork-reply") {
    const account = me().user,
      { conversation, body: msg } = await body();
    return json(unpack(await store.replyForkInbox(account.id, String(conversation ?? ""), String(msg ?? ""), account.name)));
  }
  if (step === "name") {
    await store.renameAccount(me().user.id, nameOf((await body()).name));
    return json({ ok: true });
  }
  if (step === "import") return json(unpack(await store.importMine(me().user, await readBody(request, BIGGEST_IMPORT))));
  if (step === "sign-out") {
    if (who) await store.endSession(who.ticket);
    return json({ ok: true }, { "set-cookie": cookie("", url, 0) });
  }
  if (step === "delete") {
    const userId = me().user.id;
    if ((await store.isOwner(userId)) && (await store.removeOwner(userId)).status === 409)
      throw new Refused(409, "You are the only site owner. Adopt another owner at /_fabric/admin before deleting this account");
    unpack(await store.deleteAccount(userId));
    return json({ ok: true }, { "set-cookie": cookie("", url, 0) });
  }
  throw new Refused(404, "Not found");
}

const nameOf = (value: unknown) => {
  const name = String(value ?? "")
    .replace(/[\p{C}]/gu, "")
    .trim()
    .slice(0, 40);
  if (!name) throw new Refused(400, "Choose a name");
  return name;
};
export const labelOf = (value: unknown, ua: string | null) => {
  const label = String(value ?? "")
    .replace(/[\p{C}]/gu, "")
    .trim()
    .slice(0, 48);
  return label || browserOf(ua) || "Passkey";
};
