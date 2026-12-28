// Who the owner is. There are two ways, and the first that is set up wins:
//
// 1. Cloudflare Access, with ACCESS_TEAM_DOMAIN and ACCESS_AUD. One sign-in and one agent key for many sites. See access.ts.
// 2. A passkey on this site. SETUP_CODE lets the owner make the first one, so that nobody else can be quicker. A code works once.
//    Setting a new one lets an owner who lost their passkey make another. Agents get a key each, which the owner can take back.
//
// This is only asked about addresses under /_fabric/admin, and the session cookie is only sent there.
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { labelOf, passkeysFor, random, startAccountSession, toBytes, toText } from "./accounts.ts";
import { identify, isAccessConfigured } from "./access.ts";
import { readBody, Refused, senderOf, sha256 } from "./core.ts";
import type { Kernel } from "./store.ts";
import type { AccountPasskeyInfo, Env, Who } from "./types.ts";

type Store = DurableObjectStub<Kernel>;
const COOKIE = "fabric_session",
  WEEK = 7 * 86_400_000,
  MINUTES = 5 * 60_000;
const get = async <T>(store: Store, key: string) => JSON.parse((await store.getSetting(key)) ?? "null") as T | null;
const put = (store: Store, key: string, value: unknown) => store.putSetting(key, JSON.stringify(value));

const cookieOf = (request: Request) =>
  request.headers
    .get("cookie")
    ?.split(/;\s*/)
    .find((part) => part.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);

export const signInMode = (env: Env): "access" | "passkey" => (isAccessConfigured(env) ? "access" : "passkey");

export async function whoIs(request: Request, env: Env, store: Store): Promise<Who | null> {
  if (signInMode(env) === "access") {
    const found = await identify(request, env);
    return found && { role: found.role === "owner" ? "owner" : "agent", name: found.role === "owner" ? "The owner" : "The owner's agent" };
  }
  const key = /^Bearer (\S{20,200})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (key) {
    const hash = await sha256(key),
      found = (await store.agentKeys()).find((agent) => agent.hash === hash);
    return found ? { role: "agent", name: found.name } : null;
  }
  const cookie = cookieOf(request);
  if (!cookie) return null;
  const session = await get<{ name: string; userId?: string; until: number }>(store, `session:${await sha256(cookie)}`);
  if (!session || session.until <= Date.now()) return null;
  if (session.userId && !(await store.isOwner(session.userId))) return null;
  return { role: "owner", name: session.name, userId: session.userId };
}

export async function listOwnerPasskeys(store: Store, userId?: string): Promise<AccountPasskeyInfo[]> {
  const id = userId ?? (await store.owner())?.userId;
  return id ? store.passkeyListOf(id) : [];
}

export async function signInState(env: Env, store: Store) {
  const hasOwner = (await store.ownerIds()).length > 0,
    used = await get<string>(store, "used-code");
  const fresh = Boolean(env.SETUP_CODE && env.SETUP_CODE.length >= 12 && (await sha256(env.SETUP_CODE)) !== used);
  const tooShort = Boolean(!hasOwner && env.SETUP_CODE && env.SETUP_CODE.length > 0 && env.SETUP_CODE.length < 12);
  return { hasOwner, canSetUp: fresh, tooShort };
}

export async function addAgent(store: Store, name: string): Promise<string> {
  const key = `fabric_${random()}`,
    { status, body } = await store.addAgentKey(name, await sha256(key));
  if (status >= 400) throw new Refused(status, JSON.parse(body).error);
  return key;
}
export async function listAgents(store: Store) {
  return (await store.agentKeys()).map(({ id, name, at }) => ({ id, name, at }));
}

const sessionCookie = (value: string, url: URL, seconds: number) =>
  `${COOKIE}=${value}; Path=/_fabric/admin; HttpOnly; SameSite=Strict; Max-Age=${seconds}${url.protocol === "https:" ? "; Secure" : ""}`;
// Ends the session here too, so that a copy of the cookie is no use.
export async function signOut(request: Request, store: Store): Promise<string> {
  const cookie = cookieOf(request);
  if (cookie) await store.takeSetting(`session:${await sha256(cookie)}`);
  return sessionCookie("", new URL(request.url), 0);
}

// POST /_fabric/admin/sign-in/<step>, all JSON. The caller has checked that they come from this site.
export async function signInStep(step: string, request: Request, env: Env, store: Store): Promise<Response> {
  if (signInMode(env) !== "passkey") throw new Refused(404, "This site signs in with Cloudflare Access");
  // Someone could guess a setup code, so everyone together gets a limit for that. Nobody can guess a passkey's signature, and a limit for
  // everyone would let a stranger use it up and lock the owner out.
  const guessable = step === "new-options" || step === "new";
  if (!(await store.tryLimit(guessable ? "set-up" : "sign-in", senderOf(request.headers.get("cf-connecting-ip")), 40, guessable ? 1000 : Infinity)))
    throw new Refused(429, "Too many tries. Wait a day");
  const url = new URL(request.url),
    at = passkeysFor(url, env);
  const raw = await readBody(request, 20_000),
    body = (raw.trim() ? JSON.parse(raw) : {}) as Record<string, any>;
  const remember = async (value: object) => {
    const id = random();
    await store.putChallenge(`owner:${id}`, JSON.stringify({ ...value, until: Date.now() + MINUTES }), Date.now() + MINUTES);
    return id;
  };
  const recall = async <T>(id: unknown) => {
    const kept = JSON.parse((await store.takeChallenge(`owner:${String(id)}`)) ?? "null") as (T & { until: number }) | null;
    if (!kept || kept.until < Date.now()) throw new Refused(400, "That took too long. Start again");
    return kept;
  };
  const start = async (owner: { userId: string; name: string }) => {
    const secret = random();
    await put(store, `session:${await sha256(secret)}`, { name: owner.name, userId: owner.userId, until: Date.now() + WEEK });
    const headers = new Headers({ "cache-control": "no-store" });
    headers.append("set-cookie", sessionCookie(secret, url, WEEK / 1000));
    headers.append("set-cookie", await startAccountSession(owner.userId, url, store));
    return Response.json({ ok: true }, { headers });
  };
  const needCode = async (given: unknown) => {
    if (!(await signInState(env, store)).canSetUp || (await sha256(String(given))) !== (await sha256(env.SETUP_CODE!)))
      throw new Refused(403, "That setup code doesn't work here");
  };

  if (step === "new-options") {
    await needCode(body.code);
    const owner = await store.owner(),
      name =
        owner?.name ??
        String(body.name ?? "")
          .trim()
          .slice(0, 40);
    if (!name) throw new Refused(400, "Choose a name");
    const userId = owner?.userId ?? crypto.randomUUID();
    const label = labelOf(body.label, request.headers.get("user-agent"));
    const options = await generateRegistrationOptions({
      rpName: url.host,
      rpID: at.rpID,
      userName: name,
      userID: new TextEncoder().encode(userId),
      attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
    });
    return Response.json({ options, id: await remember({ challenge: options.challenge, rpID: at.rpID, name, userId, label }) });
  }
  if (step === "new") {
    await needCode(body.code);
    const kept = await recall<{ challenge: string; rpID?: string; name: string; userId: string; label?: string }>(body.id);
    const expectedRPID = kept.rpID || at.rpID;
    const { verified, registrationInfo } = await verifyRegistrationResponse({
      response: body.response,
      expectedChallenge: kept.challenge,
      expectedOrigin: at.origin,
      expectedRPID,
      requireUserVerification: false,
    }).catch(() => {
      throw new Refused(400, "That passkey didn't check out");
    });
    if (!verified || !registrationInfo) throw new Refused(400, "That passkey didn't check out");
    const { credential } = registrationInfo;
    const { status, body: made } = await store.setUpOwner(
      { id: kept.userId, name: kept.name },
      { id: credential.id, publicKey: toText(credential.publicKey), counter: credential.counter, label: kept.label || "Owner passkey", rpId: expectedRPID },
      await sha256(env.SETUP_CODE!),
    );
    if (status >= 400) throw new Refused(status, JSON.parse(made).error);
    const owner = JSON.parse(made) as { id: string; name: string };
    return start({ userId: owner.id, name: owner.name });
  }
  if (step === "options") {
    const chosenRpID = body.mode === "legacy" && at.legacyRpID ? at.legacyRpID : at.rpID;
    const options = await generateAuthenticationOptions({ rpID: chosenRpID, allowCredentials: [], userVerification: "preferred" });
    return Response.json({ options, id: await remember({ challenge: options.challenge, rpID: chosenRpID }) });
  }
  if (step === "check") {
    const kept = await recall<{ challenge: string; rpID?: string }>(body.id);
    const credId = String(body.response?.id ?? "");
    const expectedRPID = kept.rpID || at.rpID;
    const acctPk = credId ? await store.passkey(credId) : null;
    if (acctPk && (await store.isOwner(acctPk.account))) {
      const { verified, authenticationInfo } = await verifyAuthenticationResponse({
        response: body.response,
        expectedChallenge: kept.challenge,
        expectedOrigin: at.origin,
        expectedRPID,
        requireUserVerification: false,
        credential: { id: acctPk.id, publicKey: toBytes(acctPk.publicKey), counter: acctPk.counter },
      }).catch(() => {
        throw new Refused(403, "That passkey didn't check out");
      });
      if (!verified) throw new Refused(403, "That passkey didn't check out");
      await store.usedPasskey(acctPk.id, authenticationInfo.newCounter, expectedRPID);
      const acct = await store.accountById(acctPk.account);
      if (!acct) throw new Refused(403, "This site doesn't know that passkey");
      return start({ userId: acct.id, name: acct.name });
    }
    throw new Refused(403, "This site doesn't know that passkey");
  }
  throw new Refused(404, "Not found");
}

// POST /_fabric/admin/passkey/<step>, authenticated owner only.
// Lets a signed-in owner (primary or adopted) register a native passkey for the current domain and retire legacy ones.
export async function ownerPasskeyStep(step: string, request: Request, env: Env, store: Store, who: Who): Promise<Response> {
  if (signInMode(env) !== "passkey") throw new Refused(404, "This site signs in with Cloudflare Access");
  const url = new URL(request.url),
    at = passkeysFor(url, env);
  const raw = await readBody(request, 20_000),
    body = (raw.trim() ? JSON.parse(raw) : {}) as Record<string, any>;
  const json = (value: unknown) => Response.json(value, { headers: { "cache-control": "no-store" } });
  const ownerId = who.userId ?? (await store.owner())?.userId,
    account = ownerId ? await store.accountById(ownerId) : null;
  if (!account) throw new Refused(404, "No owner account found");
  const targetUser = { id: account.id, name: account.name };

  if (step === "new-options") {
    const label = labelOf(body.label, request.headers.get("user-agent"));
    const excludeCredentials = (await store.passkeyListOf(targetUser.id))
      .filter((pk) => (pk.rpId || (at.legacyRpID ?? at.rpID)) === at.rpID)
      .map((pk) => ({ id: pk.id }));
    const options = await generateRegistrationOptions({
      rpName: url.host,
      rpID: at.rpID,
      userName: targetUser.name,
      userDisplayName: targetUser.name,
      userID: new TextEncoder().encode(targetUser.id),
      attestationType: "none",
      excludeCredentials,
      authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
    });
    const id = random();
    await store.putChallenge(
      `owner-passkey:${id}`,
      JSON.stringify({ challenge: options.challenge, rpID: at.rpID, label, userId: targetUser.id, until: Date.now() + MINUTES }),
      Date.now() + MINUTES,
    );
    return json({ options, id });
  }
  if (step === "new") {
    const kept = JSON.parse((await store.takeChallenge(`owner-passkey:${String(body.id)}`)) ?? "null") as {
      challenge: string;
      rpID: string;
      label: string;
      userId?: string;
      until: number;
    } | null;
    if (!kept || kept.until < Date.now()) throw new Refused(400, "That took too long. Start again");
    if (kept.userId && kept.userId !== targetUser.id) throw new Refused(403, "That challenge belongs to another account");
    const { verified, registrationInfo } = await verifyRegistrationResponse({
      response: body.response,
      expectedChallenge: kept.challenge,
      expectedOrigin: at.origin,
      expectedRPID: kept.rpID,
      requireUserVerification: false,
    }).catch(() => {
      throw new Refused(400, "That passkey didn't check out");
    });
    if (!verified || !registrationInfo) throw new Refused(400, "That passkey didn't check out");
    const { credential } = registrationInfo;
    const saved = await store.addPasskey(
      targetUser,
      { id: credential.id, publicKey: toText(credential.publicKey), counter: credential.counter, label: kept.label || "Owner passkey", rpId: kept.rpID },
      true,
    );
    const parsed = JSON.parse(saved.body);
    if (saved.status >= 400) throw new Refused(saved.status, parsed.error);
    const legacyAccountCount = at.legacyRpID ? await store.legacyPasskeyAccountCount(at.rpID) : 0;
    return json({ ...parsed, legacyAccountCount });
  }
  if (step === "remove") {
    const removed = await store.removePasskey(targetUser.id, String(body.passkeyId ?? ""));
    if (removed.status >= 400) throw new Refused(removed.status, JSON.parse(removed.body).error);
    const legacyAccountCount = at.legacyRpID ? await store.legacyPasskeyAccountCount(at.rpID) : 0;
    return json({ ok: true, legacyAccountCount });
  }
  throw new Refused(404, "Not found");
}
