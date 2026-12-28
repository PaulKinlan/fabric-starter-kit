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
import type { Env, Kernel } from "./store.ts";

export type Who = { role: "owner" | "agent"; name: string; userId?: string };
type Store = DurableObjectStub<Kernel>;
interface Passkey { id: string; publicKey: string; counter: number; label?: string; rpId?: string; at?: number; lastUsed?: number | null }
export interface OwnerPasskeyInfo { id: string; label: string; rpId: string; at: number | null; lastUsed: number | null }
interface Owner { name: string; userId: string; passkeys: Passkey[] }
interface AgentKey { id: string; name: string; hash: string; at: number }

const COOKIE = "fabric_session", WEEK = 7 * 86_400_000, MINUTES = 5 * 60_000;
const get = async <T>(store: Store, key: string) => JSON.parse((await store.getSetting(key)) ?? "null") as T | null;
const put = (store: Store, key: string, value: unknown) => store.putSetting(key, JSON.stringify(value));

const cookieOf = (request: Request) => request.headers.get("cookie")?.split(/;\s*/).find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);

export const signInMode = (env: Env): "access" | "passkey" => (isAccessConfigured(env) ? "access" : "passkey");

export async function whoIs(request: Request, env: Env, store: Store): Promise<Who | null> {
  if (signInMode(env) === "access") {
    const found = await identify(request, env);
    return found && { role: found.role === "owner" ? "owner" : "agent", name: found.role === "owner" ? "The owner" : "The owner's agent" };
  }
  const key = /^Bearer (\S{20,200})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (key) {
    const hash = await sha256(key), found = ((await get<AgentKey[]>(store, "agents")) ?? []).find((agent) => agent.hash === hash);
    return found ? { role: "agent", name: found.name } : null;
  }
  const cookie = cookieOf(request);
  if (!cookie) return null;
  const session = await get<{ name: string; userId?: string; until: number }>(store, `session:${await sha256(cookie)}`);
  if (!session || session.until <= Date.now()) return null;
  if (session.userId && !(await isOwnerAccount(store, session.userId))) return null;
  return { role: "owner", name: session.name, userId: session.userId };
}

async function activeOwnerIds(store: Store): Promise<Set<string>> {
  const ids = new Set<string>();
  const owner = await get<Owner>(store, "owner");
  if (owner && owner.passkeys.length > 0) ids.add(owner.userId);
  const adopted = (await get<string[]>(store, "owner-accounts")) ?? [];
  for (const id of adopted) {
    if (ids.has(id)) continue;
    const acct = await store.accountById(id);
    if (acct && (await store.passkeysOf(id)).length > 0) ids.add(id);
  }
  return ids;
}
export async function listOwnerAccountIds(store: Store): Promise<string[]> {
  return [...(await activeOwnerIds(store))];
}
export async function adoptOwnerAccount(store: Store, accountId: string): Promise<{ status: number; body: string }> {
  const cleanId = String(accountId ?? "").trim();
  const acct = cleanId ? await store.accountById(cleanId) : null;
  if (!acct) return { status: 404, body: JSON.stringify({ error: "No such account" }) };
  if (!(await store.passkeysOf(cleanId)).length) return { status: 400, body: JSON.stringify({ error: "That account has no passkey yet" }) };
  const active = await activeOwnerIds(store);
  if (active.has(cleanId)) return { status: 200, body: JSON.stringify({ ok: true, name: acct.name }) };
  if (active.size >= 20) return { status: 400, body: JSON.stringify({ error: "There can be 20 owners at most" }) };
  const adopted = (await get<string[]>(store, "owner-accounts")) ?? [];
  await put(store, "owner-accounts", [...new Set([...adopted, cleanId])]);
  return { status: 200, body: JSON.stringify({ ok: true, name: acct.name }) };
}
export async function removeOwnerAccount(store: Store, accountId: string): Promise<{ status: number; body: string }> {
  const cleanId = String(accountId ?? "").trim();
  const active = await activeOwnerIds(store);
  if (!active.has(cleanId)) return { status: 404, body: JSON.stringify({ error: "That account is not an owner" }) };
  if (active.size <= 1) return { status: 409, body: JSON.stringify({ error: "Keep at least one owner so nobody gets locked out" }) };
  const owner = await get<Owner>(store, "owner");
  if (owner?.userId === cleanId) await store.takeSetting("owner");
  const adopted = (await get<string[]>(store, "owner-accounts")) ?? [];
  const next = adopted.filter((id) => id !== cleanId);
  if (next.length !== adopted.length) await put(store, "owner-accounts", next);
  return { status: 200, body: JSON.stringify({ ok: true }) };
}

export async function ownerPasskey(store: Store, credentialId: string): Promise<{ owner: { userId: string; name: string }; passkey: Passkey } | null> {
  const owner = await get<Owner>(store, "owner");
  const passkey = owner?.passkeys.find(({ id }) => id === credentialId);
  return owner && passkey ? { owner: { userId: owner.userId, name: owner.name }, passkey } : null;
}
export async function isOwnerAccount(store: Store, accountId: string): Promise<boolean> {
  return (await activeOwnerIds(store)).has(accountId);
}
export async function usedOwnerPasskey(store: Store, credentialId: string, counter: number, rpId = ""): Promise<void> {
  const owner = await get<Owner>(store, "owner");
  const passkey = owner?.passkeys.find(({ id }) => id === credentialId);
  if (!owner || !passkey) return;
  if (counter > passkey.counter) passkey.counter = counter;
  if (!passkey.rpId && rpId) passkey.rpId = rpId;
  passkey.lastUsed = Date.now();
  await put(store, "owner", owner);
}
export async function listOwnerPasskeys(store: Store, userId?: string): Promise<OwnerPasskeyInfo[]> {
  const owner = await get<Owner>(store, "owner");
  if (owner && (!userId || owner.userId === userId)) {
    return owner.passkeys.map((p) => ({
      id: p.id,
      label: p.label || "Owner passkey",
      rpId: p.rpId || "",
      at: p.at ?? null,
      lastUsed: p.lastUsed ?? null,
    }));
  }
  if (!userId) return [];
  return (await store.passkeyListOf(userId)).map((p) => ({
    id: p.id,
    label: p.label || "Passkey",
    rpId: p.rpId || "",
    at: p.at ?? null,
    lastUsed: p.lastUsed ?? null,
  }));
}

export async function signInState(env: Env, store: Store) {
  const hasOwner = (await activeOwnerIds(store)).size > 0, used = await get<string>(store, "used-code");
  const fresh = Boolean(env.SETUP_CODE && env.SETUP_CODE.length >= 12 && (await sha256(env.SETUP_CODE)) !== used);
  const tooShort = Boolean(!hasOwner && env.SETUP_CODE && env.SETUP_CODE.length > 0 && env.SETUP_CODE.length < 12);
  return { hasOwner, canSetUp: fresh, tooShort };
}

// Agents' keys are shown once, and only their hashes are kept.
export async function addAgent(store: Store, name: string): Promise<string> {
  const agents = (await get<AgentKey[]>(store, "agents")) ?? [], key = `fabric_${random()}`;
  if (!name.trim() || agents.length >= 20) throw new Refused(400, "Give it a name. There can be 20 at most");
  await put(store, "agents", [...agents, { id: crypto.randomUUID(), name: name.trim().slice(0, 60), hash: await sha256(key), at: Date.now() }]);
  return key;
}
export async function listAgents(store: Store) { return ((await get<AgentKey[]>(store, "agents")) ?? []).map(({ id, name, at }) => ({ id, name, at })); }
export async function removeAgent(store: Store, id: string) {
  await put(store, "agents", ((await get<AgentKey[]>(store, "agents")) ?? []).filter((agent) => agent.id !== id));
}

const sessionCookie = (value: string, url: URL, seconds: number) => `${COOKIE}=${value}; Path=/_fabric/admin; HttpOnly; SameSite=Strict; Max-Age=${seconds}${url.protocol === "https:" ? "; Secure" : ""}`;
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
  if (!(await store.tryLimit(guessable ? "set-up" : "sign-in", senderOf(request.headers.get("cf-connecting-ip")), 40, guessable ? 1000 : Infinity))) throw new Refused(429, "Too many tries. Wait a day");
  const url = new URL(request.url), at = passkeysFor(url, env);
  const raw = await readBody(request, 20_000), body = (raw.trim() ? JSON.parse(raw) : {}) as Record<string, any>;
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
    if (!(await signInState(env, store)).canSetUp || (await sha256(String(given))) !== (await sha256(env.SETUP_CODE!))) throw new Refused(403, "That setup code doesn't work here");
  };

  if (step === "new-options") {
    await needCode(body.code);
    const owner = await get<Owner>(store, "owner"), name = owner?.name ?? String(body.name ?? "").trim().slice(0, 40);
    if (!name) throw new Refused(400, "Choose a name");
    const userId = owner?.userId ?? crypto.randomUUID();
    const label = labelOf(body.label, request.headers.get("user-agent"));
    const options = await generateRegistrationOptions({ rpName: url.host, rpID: at.rpID, userName: name, userID: new TextEncoder().encode(userId), attestationType: "none", authenticatorSelection: { residentKey: "required", userVerification: "preferred" } });
    return Response.json({ options, id: await remember({ challenge: options.challenge, rpID: at.rpID, name, userId, label }) });
  }
  if (step === "new") {
    await needCode(body.code);
    const kept = await recall<{ challenge: string; rpID?: string; name: string; userId: string; label?: string }>(body.id);
    const expectedRPID = kept.rpID || at.rpID;
    const { verified, registrationInfo } = await verifyRegistrationResponse({ response: body.response, expectedChallenge: kept.challenge, expectedOrigin: at.origin, expectedRPID, requireUserVerification: false }).catch(() => { throw new Refused(400, "That passkey didn't check out"); });
    if (!verified || !registrationInfo) throw new Refused(400, "That passkey didn't check out");
    const now = Date.now();
    const { credential } = registrationInfo, owner = (await get<Owner>(store, "owner")) ?? { name: kept.name, userId: kept.userId, passkeys: [] };
    const newKey: Passkey = { id: credential.id, publicKey: toText(credential.publicKey), counter: credential.counter, label: kept.label || "Owner passkey", rpId: expectedRPID, at: now, lastUsed: now };
    await put(store, "used-code", await sha256(env.SETUP_CODE!));
    await put(store, "owner", { ...owner, passkeys: [...owner.passkeys, newKey] });
    await store.ensureOwnerAccount({ id: owner.userId, name: owner.name }, newKey);
    return start(owner);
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
    const owner = await get<Owner>(store, "owner"), passkey = owner?.passkeys.find(({ id }) => id === credId);
    if (owner && passkey) {
      const { verified, authenticationInfo } = await verifyAuthenticationResponse({ response: body.response, expectedChallenge: kept.challenge, expectedOrigin: at.origin, expectedRPID, requireUserVerification: false, credential: { id: passkey.id, publicKey: toBytes(passkey.publicKey), counter: passkey.counter } }).catch(() => { throw new Refused(403, "That passkey didn't check out"); });
      if (!verified) throw new Refused(403, "That passkey didn't check out");
      passkey.counter = authenticationInfo.newCounter;
      if (!passkey.rpId) passkey.rpId = expectedRPID;
      passkey.lastUsed = Date.now();
      await put(store, "owner", owner);
      await store.ensureOwnerAccount({ id: owner.userId, name: owner.name }, passkey);
      return start(owner);
    }
    const acctPk = credId ? await store.passkey(credId) : null;
    if (acctPk && (await activeOwnerIds(store)).has(acctPk.account)) {
      const { verified, authenticationInfo } = await verifyAuthenticationResponse({ response: body.response, expectedChallenge: kept.challenge, expectedOrigin: at.origin, expectedRPID, requireUserVerification: false, credential: { id: acctPk.id, publicKey: toBytes(acctPk.publicKey), counter: acctPk.counter } }).catch(() => { throw new Refused(403, "That passkey didn't check out"); });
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
  const url = new URL(request.url), at = passkeysFor(url, env);
  const raw = await readBody(request, 20_000), body = (raw.trim() ? JSON.parse(raw) : {}) as Record<string, any>;
  const json = (value: unknown) => Response.json(value, { headers: { "cache-control": "no-store" } });
  const owner = await get<Owner>(store, "owner");
  const isPrimary = Boolean(owner && (!who.userId || owner.userId === who.userId));
  const adoptedAccount = !isPrimary && who.userId ? await store.accountById(who.userId) : null;
  if (!isPrimary && !adoptedAccount) throw new Refused(404, "No owner account found");
  const targetUser = isPrimary ? { id: owner!.userId, name: owner!.name } : { id: adoptedAccount!.id, name: adoptedAccount!.name };

  if (step === "new-options") {
    const label = labelOf(body.label, request.headers.get("user-agent"));
    const existingList = isPrimary ? owner!.passkeys : await store.passkeyListOf(targetUser.id);
    const excludeCredentials = existingList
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
    await store.putChallenge(`owner-passkey:${id}`, JSON.stringify({ challenge: options.challenge, rpID: at.rpID, label, userId: targetUser.id, until: Date.now() + MINUTES }), Date.now() + MINUTES);
    return json({ options, id });
  }
  if (step === "new") {
    const kept = JSON.parse((await store.takeChallenge(`owner-passkey:${String(body.id)}`)) ?? "null") as { challenge: string; rpID: string; label: string; userId?: string; until: number } | null;
    if (!kept || kept.until < Date.now()) throw new Refused(400, "That took too long. Start again");
    if (kept.userId && kept.userId !== targetUser.id) throw new Refused(403, "That challenge belongs to another account");
    const { verified, registrationInfo } = await verifyRegistrationResponse({
      response: body.response,
      expectedChallenge: kept.challenge,
      expectedOrigin: at.origin,
      expectedRPID: kept.rpID,
      requireUserVerification: false,
    }).catch(() => { throw new Refused(400, "That passkey didn't check out"); });
    if (!verified || !registrationInfo) throw new Refused(400, "That passkey didn't check out");
    const { credential } = registrationInfo, now = Date.now();
    if (isPrimary) {
      if (owner!.passkeys.some((p) => p.id === credential.id)) throw new Refused(409, "That passkey is already registered");
      if (owner!.passkeys.length >= 10) throw new Refused(400, "An owner can have up to 10 passkeys");
      const newKey: Passkey = { id: credential.id, publicKey: toText(credential.publicKey), counter: credential.counter, label: kept.label || "Owner passkey", rpId: kept.rpID, at: now, lastUsed: now };
      await put(store, "owner", { ...owner!, passkeys: [...owner!.passkeys, newKey] });
      await store.ensureOwnerAccount(targetUser, newKey);
      const legacyAccountCount = at.legacyRpID ? await store.legacyPasskeyAccountCount(at.rpID) : 0;
      return json({ ok: true, passkey: { id: newKey.id, label: newKey.label!, rpId: newKey.rpId!, at: now, lastUsed: now }, legacyAccountCount });
    }
    const saved = await store.addPasskey(targetUser, { id: credential.id, publicKey: toText(credential.publicKey), counter: credential.counter, label: kept.label || "Owner passkey", rpId: kept.rpID }, true);
    const parsed = JSON.parse(saved.body);
    if (saved.status >= 400) throw new Refused(saved.status, parsed.error);
    const legacyAccountCount = at.legacyRpID ? await store.legacyPasskeyAccountCount(at.rpID) : 0;
    return json({ ...parsed, legacyAccountCount });
  }
  if (step === "remove") {
    const passkeyId = String(body.passkeyId ?? "");
    if (isPrimary) {
      if (owner!.passkeys.length <= 1) throw new Refused(409, "Keep at least one passkey so you don't lock yourself out");
      const next = owner!.passkeys.filter((p) => p.id !== passkeyId);
      if (next.length === owner!.passkeys.length) throw new Refused(404, "No such owner passkey");
      await put(store, "owner", { ...owner!, passkeys: next });
      // Mirror removal into the owner's visitor account row if another passkey remains there too.
      await store.removePasskey(owner!.userId, passkeyId).catch(() => {});
    } else {
      const removed = await store.removePasskey(targetUser.id, passkeyId);
      if (removed.status >= 400) throw new Refused(removed.status, JSON.parse(removed.body).error);
    }
    const legacyAccountCount = at.legacyRpID ? await store.legacyPasskeyAccountCount(at.rpID) : 0;
    return json({ ok: true, legacyAccountCount });
  }
  throw new Refused(404, "Not found");
}
