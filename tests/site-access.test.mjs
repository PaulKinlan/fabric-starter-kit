import assert from "node:assert/strict";
import { after, test } from "node:test";
import { code, heading, makePasskey, startSite } from "./harness.mjs";

const app = await startSite({ vars: { REQUIRE_ACCOUNT_TO_PUBLISH: "no" } });
after(app.stop);
const { site, get, post, accountPost } = app;
const ownerKey = makePasskey(site);
const step = (name, body, origin = site) => post(`/_fabric/admin/sign-in/${name}`, body, { origin });

test("nobody gets in without the setup code or the passkey", async () => {
  assert.equal((await get("/_fabric/admin")).status, 401);
  assert.equal((await post("/_fabric/admin/undo", new URLSearchParams({ id: 2 }))).status, 401);
  assert.equal((await post("/_fabric/admin/mcp", { id: 1 }, { "content-type": "application/json" })).status, 401);
  assert.equal((await step("new-options", { code: "wrong", name: "Eve" })).status, 403);
  assert.equal((await step("new-options", { code, name: "Eve" }, "https://evil.example")).status, 403);
});

test("the owner makes a passkey once, and signs in with it", async () => {
  const { options, id } = await (await step("new-options", { code, name: "Pat" })).json();
  assert.equal((await step("new", { code, id, response: ownerKey.created(options.challenge) })).status, 200);
  assert.equal((await step("new-options", { code, name: "Eve" })).status, 403, "a code works once");
  const again = await (await step("options", {})).json(),
    answer = ownerKey.signed(again.options.challenge);
  const entered = await step("check", { id: again.id, response: answer });
  assert.equal(entered.status, 200);
  const setCookies = entered.headers.getSetCookie();
  const adminCookieHeader = setCookies.find((c) => c.startsWith("fabric_session="));
  const accountCookieHeader = setCookies.find((c) => c.startsWith("fabric_account="));
  assert.match(adminCookieHeader ?? "", /Path=\/_fabric\/admin; HttpOnly; SameSite=Strict/);
  assert.match(accountCookieHeader ?? "", /Path=\/; HttpOnly; SameSite=Lax/);
  const cookie = adminCookieHeader.split(";")[0];
  const owner = (path, fields) => post(`/_fabric/admin/${path}`, new URLSearchParams(fields), { cookie, origin: site });
  let ownerAcct = accountCookieHeader.split(";")[0];
  assert.equal((await step("check", { id: again.id, response: answer })).status, 400, "an answer works once");
  assert.match(await (await get("/_fabric/admin", { cookie })).text(), /Signed in as <strong>Pat/);
  assert.match(await (await get("/", { cookie: ownerAcct })).text(), /Your account, Pat/);
  const ownerAcctPage = await (await get("/_fabric/account", { cookie: ownerAcct })).text();
  assert.match(ownerAcctPage, /Account ID: <code>[0-9a-f-]{36}<\/code>/i);
  assert.match(ownerAcctPage, /Pat/);
  assert.equal((await get("/_fabric/admin", { cookie: ownerAcct })).status, 401, "account cookie alone never grants admin");

  // Owner passkey also works directly on /_fabric/account sign-in.
  assert.ok((await (await get("/_fabric/admin")).text()).includes("Moved this site from another domain?"));
  const acctOpts1 = await (await accountPost("options", {})).json();
  const acctIn1 = await accountPost("check", { id: acctOpts1.id, response: ownerKey.signed(acctOpts1.options.challenge) });
  assert.equal(acctIn1.status, 200);
  ownerAcct = acctIn1.headers.get("set-cookie").split(";")[0];
  assert.match(await (await get("/", { cookie: ownerAcct })).text(), /Your account, Pat/);

  // Sole owner cannot self-delete via /_fabric/account/delete without adopting another owner first.
  assert.equal((await accountPost("delete", {}, { cookie: ownerAcct })).status, 409);

  const page = await (await owner("agent", { name: "Pat's agent" })).text();
  assert.match(page, /fabric_[\w-]+/);
});

test("REQUIRE_ACCOUNT_TO_PUBLISH defaults to yes and gates anonymous forks/PRs while keeping reads and inbox open", async () => {
  const gated = await startSite(),
    { site: gatedSite, stop } = gated;
  try {
    const info = await (await fetch(`${gatedSite}/_fabric`, { headers: { accept: "application/json" } })).json();
    assert.equal(info.starterKit.requireAccountToPublish, true);
    const anonFork = await fetch(`${gatedSite}/_fabric/forks`, { method: "POST", body: JSON.stringify({ note: "x", changes: heading("A", "B") }) });
    assert.equal(anonFork.status, 401);
    const errBody = await anonFork.json();
    assert.equal(errBody.accountUrl, `${gatedSite}/_fabric/account`);
    assert.equal(errBody.agentRegisterUrl, `${gatedSite}/_fabric/agents/register`);
    const anonPr = await fetch(`${gatedSite}/_fabric/pull-requests`, { method: "POST", body: JSON.stringify({ note: "x" }) });
    assert.equal(anonPr.status, 401);
    const inboxRes = await fetch(`${gatedSite}/_fabric/inbox`, { method: "POST", body: "Anonymous question" });
    assert.equal(inboxRes.status, 202);
  } finally {
    stop();
  }
});

test("passkey domain migration supports legacy ROR sign-in and native owner/visitor re-registration", async () => {
  const migration = await startSite({ vars: (port) => ({ PASSKEY_HOME: "legacy.example", ADDRESSES: `localhost:${port}` }) });
  const { port: migPort, site: migSite, stop } = migration;
  const migPasskey = (rpId) => makePasskey(migSite, rpId);
  const migPost = (path, body, headers = {}) =>
    fetch(migSite + path, { method: "POST", headers: { origin: migSite, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  try {
    // 1. Related Origin Requests JSON is served with expected origin.
    const rorRes = await fetch(`${migSite}/.well-known/webauthn`);
    assert.equal(rorRes.status, 200);
    assert.deepEqual(await rorRes.json(), { origins: [`https://localhost:${migPort}`] });

    // 2. Dual-RPID options: default is native (localhost), mode:"legacy" uses PASSKEY_HOME.
    const adminNativeOpts = await (await migPost("/_fabric/admin/sign-in/options", {})).json();
    assert.equal(adminNativeOpts.options.rpId, "localhost");
    const adminLegacyOpts = await (await migPost("/_fabric/admin/sign-in/options", { mode: "legacy" })).json();
    assert.equal(adminLegacyOpts.options.rpId, "legacy.example");

    const acctNativeOpts = await (await migPost("/_fabric/account/options", {})).json();
    assert.equal(acctNativeOpts.options.rpId, "localhost");
    const acctLegacyOpts = await (await migPost("/_fabric/account/options", { mode: "legacy" })).json();
    assert.equal(acctLegacyOpts.options.rpId, "legacy.example");

    // 3. Initial owner registration binds natively to localhost (never PASSKEY_HOME).
    const pk1 = migPasskey("localhost");
    const newOwnerOpts = await (await migPost("/_fabric/admin/sign-in/new-options", { code, name: "Owner" })).json();
    assert.equal(newOwnerOpts.options.rp.id, "localhost");
    const newOwnerRes = await migPost("/_fabric/admin/sign-in/new", { code, id: newOwnerOpts.id, response: pk1.created(newOwnerOpts.options.challenge) });
    assert.equal(newOwnerRes.status, 200);
    const adminCookie = newOwnerRes.headers
      .getSetCookie()
      .find((c) => c.startsWith("fabric_session="))
      .split(";")[0];

    // 4. Signed-out pages expose legacy sign-in buttons once an owner exists.
    assert.ok((await (await fetch(`${migSite}/_fabric/admin`)).text()).includes('id="sign-in-legacy"'));
    assert.ok((await (await fetch(`${migSite}/_fabric/account`)).text()).includes('id="enter-legacy"'));

    // 5. Authenticated owner can list passkeys, add a second native passkey without SETUP_CODE, and remove one (but never the last).
    const adminHtml1 = await (await fetch(`${migSite}/_fabric/admin`, { headers: { cookie: adminCookie } })).text();
    assert.ok(adminHtml1.includes('id="owner-passkey-list"'));
    assert.ok(adminHtml1.includes("All visitor accounts have a native passkey"));
    assert.ok(adminHtml1.includes("Moving this site to a new domain?"));
    assert.ok(adminHtml1.includes("PASSKEY_HOME=localhost"));

    const pk2 = migPasskey("localhost");
    const addOpts = await (await migPost("/_fabric/admin/passkey/new-options", { label: "Migration key" }, { cookie: adminCookie })).json();
    assert.equal(addOpts.options.rp.id, "localhost");
    const addRes = await (
      await migPost("/_fabric/admin/passkey/new", { id: addOpts.id, response: pk2.created(addOpts.options.challenge) }, { cookie: adminCookie })
    ).json();
    assert.equal(addRes.ok, true);
    assert.equal(addRes.passkey.rpId, "localhost");
    assert.equal(addRes.passkey.label, "Migration key");
    assert.equal(addRes.legacyAccountCount, 0);

    // Owner's linked /_fabric/account page notes that Owner → Passkeys covers both admin and account.
    const ownerAcctCookie = newOwnerRes.headers
      .getSetCookie()
      .find((c) => c.startsWith("fabric_account="))
      .split(";")[0];
    const ownerAcctHtml = await (await fetch(`${migSite}/_fabric/account`, { headers: { cookie: ownerAcctCookie } })).text();
    assert.ok(ownerAcctHtml.includes('href="/_fabric/admin#passkeys"'));

    const adminHtml2 = await (await fetch(`${migSite}/_fabric/admin`, { headers: { cookie: adminCookie } })).text();
    assert.ok(adminHtml2.includes("Migration key"));
    assert.ok(adminHtml2.includes("You have 2 owner passkeys."));

    // Remove first passkey succeeds; removing the remaining one returns 409.
    assert.equal((await migPost("/_fabric/admin/passkey/remove", { passkeyId: pk1.id }, { cookie: adminCookie })).status, 200);
    assert.equal((await migPost("/_fabric/admin/passkey/remove", { passkeyId: pk2.id }, { cookie: adminCookie })).status, 409);

    // 6. Visitor registration binds natively to localhost and displays rpId on /_fabric/account.
    const visitorPk = migPasskey("localhost");
    const vOpts = await (await migPost("/_fabric/account/new-options", { name: "Visitor" })).json();
    assert.equal(vOpts.options.rp.id, "localhost");
    const vRes = await migPost("/_fabric/account/new", { id: vOpts.id, response: visitorPk.created(vOpts.options.challenge) });
    assert.equal(vRes.status, 200);
    const vCookie = vRes.headers.get("set-cookie").split(";")[0];
    const vHtml = await (await fetch(`${migSite}/_fabric/account`, { headers: { cookie: vCookie } })).text();
    assert.ok(vHtml.includes('id="passkey-list"'));
    assert.ok(vHtml.includes("<code>localhost</code>"));
    assert.ok(!vHtml.includes('id="passkey-migrate-banner"'), "native visitor passkey needs no migration banner");

    // 7. Primary owner adopts the visitor account as a site Owner.
    const adminHtml3 = await (await fetch(`${migSite}/_fabric/admin`, { headers: { cookie: adminCookie } })).text();
    const visitorIdMatch = /<strong>Visitor<\/strong>[\s\S]*?action="\/_fabric\/admin\/owner-add"[^>]*>[\s\S]*?name="id" value="([^"]+)"/.exec(adminHtml3);
    assert.ok(visitorIdMatch, "admin #people shows Make owner button for Visitor");
    const visitorId = visitorIdMatch[1];
    const migForm = (path, fields, headers = {}) =>
      fetch(migSite + path, {
        method: "POST",
        headers: { origin: migSite, "content-type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams(fields),
        redirect: "manual",
      });
    assert.equal((await migForm("/_fabric/admin/owner-add", { id: visitorId }, { cookie: adminCookie })).status, 303);

    // Adopted owner signs into /_fabric/admin with its own passkey.
    const adoptOpts = await (await migPost("/_fabric/admin/sign-in/options", {})).json();
    const adoptCheck = await migPost("/_fabric/admin/sign-in/check", { id: adoptOpts.id, response: visitorPk.signed(adoptOpts.options.challenge) });
    assert.equal(adoptCheck.status, 200);
    const adoptedAdminCookie = adoptCheck.headers
      .getSetCookie()
      .find((c) => c.startsWith("fabric_session="))
      .split(";")[0];
    const adoptedAdminHtml = await (await fetch(`${migSite}/_fabric/admin`, { headers: { cookie: adoptedAdminCookie } })).text();
    assert.ok(adoptedAdminHtml.includes("(Owner)"));
    assert.ok(adoptedAdminHtml.includes("Remove owner"));

    // Adopted owner can add a native passkey via /_fabric/admin/passkey/*.
    const visitorPk2 = migPasskey("localhost");
    const vAddOpts = await (await migPost("/_fabric/admin/passkey/new-options", { label: "Adopted key" }, { cookie: adoptedAdminCookie })).json();
    const vAddRes = await (
      await migPost("/_fabric/admin/passkey/new", { id: vAddOpts.id, response: visitorPk2.created(vAddOpts.options.challenge) }, { cookie: adoptedAdminCookie })
    ).json();
    assert.equal(vAddRes.ok, true);
    assert.equal(vAddRes.passkey.label, "Adopted key");

    // Cannot delete an account while it is still an owner (both admin and self-delete).
    assert.equal((await migForm("/_fabric/admin/account-remove", { id: visitorId }, { cookie: adminCookie })).status, 409);

    // Demoting the adopted owner immediately invalidates its /_fabric/admin session.
    assert.equal((await migForm("/_fabric/admin/owner-remove", { id: visitorId }, { cookie: adminCookie })).status, 303);
    assert.equal((await fetch(`${migSite}/_fabric/admin`, { headers: { cookie: adoptedAdminCookie } })).status, 401);

    // Cannot remove the last remaining owner.
    const adminHtml4 = await (await fetch(`${migSite}/_fabric/admin`, { headers: { cookie: adminCookie } })).text();
    assert.ok(!adminHtml4.includes("Remove owner"), "last owner has no Remove owner button");
  } finally {
    stop();
  }
});
