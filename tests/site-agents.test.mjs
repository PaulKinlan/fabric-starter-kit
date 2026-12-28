import assert from "node:assert/strict";
import { after, test } from "node:test";
import { heading, isBlank, makePasskey, ownApp, startSite, UUID_RE } from "./harness.mjs";

const app = await startSite({ vars: { REQUIRE_ACCOUNT_TO_PUBLISH: "no" } });
after(app.stop);
const { site, get, post, live, pull, offer, accountPost, form } = app;
const admin = await app.setUp(),
  { cookie } = admin,
  owner = admin.form;
const agent = await app.makeAgent(admin);
const tool = (name, args = {}, key = agent) => app.tool(name, args, key);

test("a visitor can pair an agent via cds-for-agents handshake and revoke it", async () => {
  const { cookie: account } = await app.makeAccount("Sam <b>");
  const regRes = await post("/_fabric/agents/register", JSON.stringify({ name: "steve-helper" }), { "content-type": "application/json" });
  assert.equal(regRes.status, 201);
  const reg = await regRes.json();
  assert.match(reg.agentId, UUID_RE);
  assert.equal(reg.verifyUrl, `${site}/_fabric/account?claim=${reg.agentId}`);

  // Confirming before human approval fails closed.
  const early = await post("/_fabric/agents/confirm", JSON.stringify({ agentId: reg.agentId, code: "CONF-000000" }), { "content-type": "application/json" });
  assert.equal(early.status, 403);

  // Human approves from signed-in /_fabric/account page.
  const approveRes = await accountPost("agent-approve", { claimId: reg.agentId }, { cookie: account });
  assert.equal(approveRes.status, 200);
  const approved = await approveRes.json();
  assert.match(approved.code, /^CONF-[0-9A-F]{6}$/);

  // Wrong code fails; exact CONF-XXXXXX succeeds and mints fsk_agent_ token.
  const badConfirm = await post("/_fabric/agents/confirm", JSON.stringify({ agentId: reg.agentId, code: "CONF-FFFFFF" }), {
    "content-type": "application/json",
  });
  if (approved.code !== "CONF-FFFFFF") assert.equal(badConfirm.status, 403);
  const confirmRes = await post("/_fabric/agents/confirm", JSON.stringify({ agentId: reg.agentId, code: approved.code }), {
    "content-type": "application/json",
  });
  assert.equal(confirmRes.status, 200);
  const paired = await confirmRes.json();
  assert.match(paired.token, /^fsk_agent_[0-9a-f]{64}$/);

  // whoami proves human + agent identity.
  const whoami = await (await get("/_fabric/agents/whoami", { authorization: `Bearer ${paired.token}` })).json();
  assert.equal(whoami.agentName, "steve-helper");
  assert.equal(whoami.account.name, "Sam <b>");

  // Paired agent submits a PR with verified attribution.
  const prRes = await post(
    "/_fabric/pull-requests",
    JSON.stringify({ note: "Paired PR", base: await live(), changes: heading("Anyone can plant", "Verified plant") }),
    { authorization: `Bearer ${paired.token}`, "content-type": "application/json" },
  );
  assert.equal(prRes.status, 201);
  const pr = await prRes.json();
  assert.match(pr.id, UUID_RE);
  assert.equal(pr.verified, true);
  const detail = await pull(pr.id);
  assert.equal(detail.verified, true);
  assert.equal(detail.agentName, "steve-helper");
  assert.match(detail.by, /Sam <b> \(via steve-helper\)/);

  // Revoking immediately invalidates the token.
  assert.equal((await accountPost("agent-revoke", { agentId: paired.agentId }, { cookie: account })).status, 200);
  assert.equal((await get("/_fabric/agents/whoami", { authorization: `Bearer ${paired.token}` })).status, 401);
});

test("a confirmation code can't be guessed: five wrong ones end it", async () => {
  const { cookie: account } = await app.makeAccount("Sam <b>");
  const json = { "content-type": "application/json" },
    reg = await (await post("/_fabric/agents/register", { name: "guesser" }, json)).json();
  const { code: right } = await (await accountPost("agent-approve", { claimId: reg.agentId }, { cookie: account })).json();
  const guess = (code) => post("/_fabric/agents/confirm", { agentId: reg.agentId, code }, json);
  for (let i = 0; i < 5; i++) assert.equal((await guess(right === "CONF-000000" ? "CONF-000001" : "CONF-000000")).status, 403);
  assert.equal((await guess(right)).status, 404, "also the right one, afterwards");
});

test("a fork that runs here never gets a visitor's ticket, and can't ask for a password", async () => {
  const { cookie: account } = await app.makeAccount("Sam <b>");
  const code = `export default { async fetch(request) { return new Response(request.method + " " + await request.text(), { status: 401, headers: { "www-authenticate": "Basic realm=x" } }); } };`;
  const { id } = JSON.parse((await tool("make_fork", { note: "Echo", base: 1, changes: [{ path: "app/index.js", new: code }] })).text);
  const ticket = await form(account),
    answer = await post(`/_fabric/forks/${id}/`, new URLSearchParams({ "fabric-ticket": ticket, plant: "rose" }));
  assert.equal(await answer.text(), "POST plant=rose");
  assert.equal(answer.headers.get("www-authenticate"), null);
});

test("human-issued one-time claim code pairs an agent straight from /_fabric/account", async (t) => {
  const { cookie: account } = await app.makeAccount("Sam <b>");
  // Check account page shows Account ID + claim-code prompt generator.
  const acctHtml = await (await get("/_fabric/account", { cookie: account })).text();
  assert.match(acctHtml, /Account ID: <code>[0-9a-f-]{36}<\/code>/i);
  assert.match(acctHtml, /id="prompt-mint"/);
  assert.match(acctHtml, /<textarea id="prompt-want"/);
  assert.match(acctHtml, /id="prompt-voice-btn"/);
  assert.match(acctHtml, /id="passkey-list"/);

  // Removing the only passkey is refused; adding a second lists both and allows removing one.
  const firstPkId = /data-remove-passkey="([^"]+)"/.exec(acctHtml)?.[1];
  assert.ok(firstPkId, "passkey list renders passkey ID");
  assert.equal((await accountPost("passkey-remove", { passkeyId: firstPkId }, { cookie: account })).status, 409);
  const backupKey = makePasskey(site);
  const addOpts = await (await accountPost("new-options", { label: "Backup YubiKey" }, { cookie: account })).json();
  const addRes = await (await accountPost("new", { id: addOpts.id, response: backupKey.created(addOpts.options.challenge) }, { cookie: account })).json();
  assert.equal(addRes.passkey.label, "Backup YubiKey");
  const acctHtmlTwo = await (await get("/_fabric/account", { cookie: account })).text();
  assert.ok(acctHtmlTwo.includes("Backup YubiKey"), "passkey list shows newly added label");
  assert.ok(acctHtmlTwo.includes("You have 2 passkeys."), "passkey summary updates to 2 passkeys");
  assert.equal((await accountPost("passkey-remove", { passkeyId: addRes.passkey.id }, { cookie: account })).status, 200);
  const acctHtmlAfter = await (await get("/_fabric/account", { cookie: account })).text();
  assert.ok(!acctHtmlAfter.includes("Backup YubiKey"), "removed passkey disappears from list");
  assert.ok(acctHtmlAfter.includes(firstPkId), "original passkey remains");
  assert.ok(acctHtml.includes('href="https://antigravity.google/"'), "account page includes Antigravity launcher");
  for (const proto of ["antigravity://open?prompt={q}", "codex://new?prompt={q}", "claude://claude.ai/new?q={q}", "claude-cli://open?q={q}"])
    assert.ok(acctHtml.includes(`data-protocol="${proto}"`), proto);

  // Mint single-use FSK-... claim code.
  const mintRes = await accountPost("claim-code", {}, { cookie: account });
  assert.equal(mintRes.status, 200);
  const minted = await mintRes.json();
  assert.match(minted.claimCode, /^FSK-[0-9A-F]{16}$/);
  assert.match(minted.accountId, UUID_RE);

  // Check blank starter app shows user.id and name in the prompt (without leaking any secret token/code).
  const made = await offer(ownApp, "Blank page check", await live());
  await owner("pull", { id: made.id, action: "merge", revision: (await pull(made.id)).revision });
  const signedFront = await (await get("/", { cookie: account })).text();
  assert.doesNotMatch(signedFront, /fsk_agent_[0-9a-f]{64}/, "front page must never expose bearer tokens");
  assert.doesNotMatch(signedFront, /FSK-[0-9A-F]{16}/, "front page must never expose claim codes");

  // Exact unmodified stock starter app may mint claim codes inline via fabric-ticket (never cookie alone or foreign origin).
  const pageTicket = await form(account);
  assert.ok(pageTicket);
  // Says that it was left out, once app/ holds another app: nothing else here checks the inline codes.
  await t.test("the blank first page can make a claim code", { skip: isBlank ? false : "app/ isn't the blank page any more" }, async () => {
    assert.ok(signedFront.includes(minted.accountId), "front page prompt includes signed-in user.id");
    assert.ok(signedFront.includes("Sam &#60;b&#62;"), "front page prompt includes escaped user name");
    assert.ok(signedFront.includes('id="mint-claim"'), "front page renders inline claim-code button instead of navigating away");
    const preflightClaim = await fetch(`${site}/_fabric/account/claim-code`, {
      method: "OPTIONS",
      headers: { origin: "null", "access-control-request-method": "POST", "access-control-request-headers": "content-type, fabric-ticket" },
    });
    assert.equal(preflightClaim.status, 204);
    assert.equal(preflightClaim.headers.get("access-control-allow-origin"), "null");
    assert.equal((await post("/_fabric/account/claim-code", "{}", { origin: "null", cookie: account, "content-type": "application/json" })).status, 401);
    assert.equal(
      (await post("/_fabric/account/claim-code", "{}", { origin: "https://evil.example", cookie: account, "content-type": "application/json" })).status,
      403,
    );
    const inlineMintRes = await post("/_fabric/account/claim-code", "{}", { origin: "null", "fabric-ticket": pageTicket, "content-type": "application/json" });
    assert.equal(inlineMintRes.status, 200);
    assert.equal(inlineMintRes.headers.get("access-control-allow-origin"), "null");
    const inlineMinted = await inlineMintRes.json();
    assert.match(inlineMinted.claimCode, /^FSK-[0-9A-F]{16}$/);
    const inlineClaimRes = await post("/_fabric/agents/claim", JSON.stringify({ claimCode: inlineMinted.claimCode, name: "inline-agent" }), {
      "content-type": "application/json",
    });
    assert.equal(inlineClaimRes.status, 200);
    const inlineClaimed = await inlineClaimRes.json();
    assert.equal((await accountPost("agent-revoke", { agentId: inlineClaimed.agentId }, { cookie: account })).status, 200);
  });

  await owner("undo", { id: await live() });

  // Custom/merged app code (here examples/garden) must NOT be allowed to mint pairing codes with fabric-ticket.
  const customTicket = await form(account);
  assert.ok(customTicket);
  assert.notEqual(
    (
      await fetch(`${site}/_fabric/account/claim-code`, {
        method: "OPTIONS",
        headers: { origin: "null", "access-control-request-method": "POST", "access-control-request-headers": "content-type, fabric-ticket" },
      })
    ).status,
    204,
  );
  for (const origin of ["null", "https://evil.example"]) {
    const refused = await post("/_fabric/account/claim-code", "{}", {
      origin,
      cookie: account,
      "fabric-ticket": customTicket,
      "content-type": "application/json",
    });
    assert.equal(refused.status, 403);
    assert.doesNotMatch(await refused.text(), /FSK-/);
  }

  // Agent redeems claim code once -> receives fsk_agent_ bearer token.
  const claimRes = await post("/_fabric/agents/claim", JSON.stringify({ claimCode: minted.claimCode, name: "one-shot-agent" }), {
    "content-type": "application/json",
  });
  assert.equal(claimRes.status, 200);
  const claimed = await claimRes.json();
  assert.match(claimed.token, /^fsk_agent_[0-9a-f]{64}$/);
  assert.equal(claimed.account.id, minted.accountId);

  // Second redeem fails (single-use).
  const reuseRes = await post("/_fabric/agents/claim", JSON.stringify({ claimCode: minted.claimCode, name: "second-try" }), {
    "content-type": "application/json",
  });
  assert.equal(reuseRes.status, 404);

  // Token works on whoami & PR submission.
  const whoami = await (await get("/_fabric/agents/whoami", { authorization: `Bearer ${claimed.token}` })).json();
  assert.equal(whoami.agentName, "one-shot-agent");
  const prRes = await post(
    "/_fabric/pull-requests",
    JSON.stringify({ note: "Claim-code PR", base: await live(), changes: heading("Anyone can plant", "Claim-code plant") }),
    { authorization: `Bearer ${claimed.token}`, "content-type": "application/json" },
  );
  assert.equal(prRes.status, 201);
  assert.equal((await prRes.json()).verified, true);
  assert.equal((await accountPost("agent-revoke", { agentId: claimed.agentId }, { cookie: account })).status, 200);
});

test("live account activity, contributor MCP, pair page, try import, and /_fabric discovery work together", async () => {
  const { cookie: account } = await app.makeAccount("Sam <b>");
  // /_fabric advertises contributor MCP, pair page, skill, AGENTS.md, and browser-only fallback guidance.
  const fabJson = await (await get("/_fabric", { accept: "application/json" })).json();
  assert.equal(fabJson.starterKit.mcp, "/_fabric/mcp");
  assert.equal(fabJson.starterKit.agentPair, "/_fabric/agents/pair");
  assert.equal(fabJson.starterKit.skill, "/_fabric/source/live/skills/fabric/SKILL.md");
  assert.equal(fabJson.starterKit.agentsMd, "/_fabric/source/live/AGENTS.md");
  const fabText = await (await get("/_fabric")).text();
  assert.match(fabText, /try#import/);
  assert.match(fabText, /not a read-only browser tool/i);

  // /_fabric/agents/pair renders HTML; GET /_fabric/agents/register returns 405 for non-HTML or HTML pair page for browsers.
  const pairHtml = await (await get("/_fabric/agents/pair", { accept: "text/html" })).text();
  assert.match(pairHtml, /id="pair-register"/);
  assert.match(pairHtml, /id="pair-claim"/);
  assert.equal((await get("/_fabric/agents/register", { accept: "application/json" })).status, 405);
  assert.equal((await get("/_fabric/agents/register", { accept: "text/html" })).status, 200);

  // /_fabric/try exposes Import JSON panel and Publish fork button.
  const tryHtml = await (await get("/_fabric/try")).text();
  assert.match(tryHtml, /id="import-panel"/);
  assert.match(tryHtml, /value="fork">Publish fork</);
  assert.match(tryHtml, /id="fullscreen-preview"/);

  // Sandboxed Origin: null rejects cookie-only auth on /_fabric/account/activity.
  assert.equal((await get("/_fabric/account/activity", { origin: "null", cookie: account })).status, 401);
  const preflightRes = await fetch(`${site}/_fabric/account/activity`, {
    method: "OPTIONS",
    headers: { origin: "null", "access-control-request-method": "GET", "access-control-request-headers": "fabric-ticket" },
  });
  assert.equal(preflightRes.status, 204);
  assert.equal(preflightRes.headers.get("access-control-allow-origin"), "null");

  // Register agent with accountId -> immediately shows up in human's live activity feed.
  const me = await (await get("/_fabric/account", { cookie: account })).text();
  const accountId = /Account ID: <code>([0-9a-f-]{36})<\/code>/i.exec(me)[1];
  const reg = await (await post("/_fabric/agents/register", JSON.stringify({ name: "mcp-buddy", accountId }), { "content-type": "application/json" })).json();
  const pendingAct = await (await get("/_fabric/account/activity", { cookie: account })).json();
  assert.ok(pendingAct.pendingClaims.some((c) => c.id === reg.agentId && c.status === "pending" && c.approveUrl === `/_fabric/account?claim=${reg.agentId}`));

  // Approve and confirm pairing.
  const approved = await (await accountPost("agent-approve", { claimId: reg.agentId }, { cookie: account })).json();
  const confirmed = await (
    await post("/_fabric/agents/confirm", JSON.stringify({ agentId: reg.agentId, code: approved.code }), { "content-type": "application/json" })
  ).json();
  assert.match(confirmed.token, /^fsk_agent_[0-9a-f]{64}$/);

  // Sandboxed Origin: null WITH fabric-ticket succeeds and returns activity.
  const ticket = await form(account);
  const sandboxActRes = await get("/_fabric/account/activity", { origin: "null", "fabric-ticket": ticket });
  assert.equal(sandboxActRes.status, 200);
  assert.equal(sandboxActRes.headers.get("access-control-allow-origin"), "null");
  const sandboxAct = await sandboxActRes.json();
  assert.ok(sandboxAct.agents.some((a) => a.id === confirmed.agentId && a.working === true));

  // Unauthenticated /_fabric/mcp fails closed; paired Bearer token gets scoped contributor tools (no publish/merge).
  assert.equal((await post("/_fabric/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { "content-type": "application/json" })).status, 401);
  const callContrib = async (method, params = {}) =>
    (
      await (
        await post(
          "/_fabric/mcp",
          { jsonrpc: "2.0", id: 1, method, params },
          { authorization: `Bearer ${confirmed.token}`, "content-type": "application/json" },
        )
      ).json()
    ).result;
  const listed = (await callContrib("tools/list")).tools.map((t) => t.name);
  assert.ok(listed.includes("whoami") && listed.includes("create_fork") && !listed.includes("publish") && !listed.includes("merge_pull_request"));
  assert.equal((await callContrib("tools/call", { name: "publish", arguments: {} })).isError, true);
  const who = JSON.parse((await callContrib("tools/call", { name: "whoami" })).content[0].text);
  assert.equal(who.agentName, "mcp-buddy");
  const created = JSON.parse(
    (
      await callContrib("tools/call", {
        name: "create_fork",
        arguments: { note: "MCP fork", base: await live(), changes: heading("Anyone can plant", "MCP plant") },
      })
    ).content[0].text,
  );
  assert.match(created.id, UUID_RE);
  assert.equal(created.verified, true);

  // Activity feed reflects liveVersion, the MCP fork action, and recentForks revision (updated on fork edit).
  const afterAct = await (await get("/_fabric/account/activity", { cookie: account })).json();
  assert.equal(afterAct.liveVersion, await live());
  assert.ok(afterAct.agents.some((a) => a.id === confirmed.agentId && a.lastAction === "Published a fork"));
  const mcpForkEntry = afterAct.recentForks.find((f) => f.id === created.id && f.url === `/_fabric/try#change=${created.id}`);
  assert.ok(mcpForkEntry);
  assert.match(mcpForkEntry.revision, /^[0-9a-f]{64}$/);
  await post(
    new URL(created.statusUrl).pathname,
    { note: "MCP fork v2", base: await live(), changes: heading("Anyone can plant", "MCP plant v2") },
    { authorization: `Bearer ${confirmed.token}`, "content-type": "application/json" },
  );
  const afterEditAct = await (await get("/_fabric/account/activity", { cookie: account })).json();
  const updatedEntry = afterEditAct.recentForks.find((f) => f.id === created.id);
  assert.ok(updatedEntry && updatedEntry.revision !== mcpForkEntry.revision);

  // Clean up paired agent token.
  assert.equal((await accountPost("agent-revoke", { agentId: confirmed.agentId }, { cookie: account })).status, 200);
});

test("an account can pair and use multiple agents simultaneously and revoke them independently", async () => {
  const { cookie: account } = await app.makeAccount("Sam <b>");
  const mintA = await (await accountPost("claim-code", {}, { cookie: account })).json();
  const mintB = await (await accountPost("claim-code", {}, { cookie: account })).json();
  assert.match(mintA.claimId, UUID_RE);
  assert.match(mintB.claimId, UUID_RE);
  assert.notEqual(mintA.claimId, mintB.claimId);

  const act0 = await (await get("/_fabric/account/activity", { cookie: account })).json();
  assert.ok(act0.issuedClaims.some((c) => c.id === mintA.claimId && c.status === "human_issued"));
  assert.ok(act0.issuedClaims.some((c) => c.id === mintB.claimId && c.status === "human_issued"));

  const alpha = await (
    await post("/_fabric/agents/claim", JSON.stringify({ claimCode: mintA.claimCode, name: "agent-alpha" }), { "content-type": "application/json" })
  ).json();
  const act1 = await (await get("/_fabric/account/activity", { cookie: account })).json();
  assert.ok(act1.issuedClaims.some((c) => c.id === mintA.claimId && c.status === "claimed" && c.agentName === "agent-alpha"));
  assert.ok(act1.issuedClaims.some((c) => c.id === mintB.claimId && c.status === "human_issued"));

  const beta = await (
    await post("/_fabric/agents/claim", JSON.stringify({ claimCode: mintB.claimCode, name: "agent-beta" }), { "content-type": "application/json" })
  ).json();
  const act2 = await (await get("/_fabric/account/activity", { cookie: account })).json();
  assert.ok(act2.agents.some((a) => a.id === alpha.agentId && a.name === "agent-alpha"));
  assert.ok(act2.agents.some((a) => a.id === beta.agentId && a.name === "agent-beta"));

  const forkA = await (
    await post("/_fabric/forks", JSON.stringify({ note: "Alpha fork", base: await live(), changes: heading("Anyone can plant", "Alpha plant") }), {
      authorization: `Bearer ${alpha.token}`,
      "content-type": "application/json",
    })
  ).json();
  const forkB = await (
    await post("/_fabric/forks", JSON.stringify({ note: "Beta fork", base: await live(), changes: heading("Anyone can plant", "Beta plant") }), {
      authorization: `Bearer ${beta.token}`,
      "content-type": "application/json",
    })
  ).json();
  assert.equal((await pull(forkA.id)).agentName, "agent-alpha");
  assert.equal((await pull(forkB.id)).agentName, "agent-beta");

  // Revoking one agent leaves the other active.
  assert.equal((await accountPost("agent-revoke", { agentId: alpha.agentId }, { cookie: account })).status, 200);
  assert.equal((await get("/_fabric/agents/whoami", { authorization: `Bearer ${alpha.token}` })).status, 401);
  assert.equal((await get("/_fabric/agents/whoami", { authorization: `Bearer ${beta.token}` })).status, 200);
  assert.equal((await accountPost("agent-revoke", { agentId: beta.agentId }, { cookie: account })).status, 200);
});

test("per-fork inbox routes messages to the fork owner and paired agents only", async () => {
  const { cookie: account } = await app.makeAccount("Sam <b>");
  const mintA = await (await accountPost("claim-code", {}, { cookie: account })).json();
  const agentA = await (
    await post("/_fabric/agents/claim", JSON.stringify({ claimCode: mintA.claimCode, name: "fork-owner-bot" }), { "content-type": "application/json" })
  ).json();
  const ownedFork = await (
    await post("/_fabric/forks", JSON.stringify({ note: "Inbox demo fork", base: await live(), changes: heading("Anyone can plant", "Inbox plant") }), {
      authorization: `Bearer ${agentA.token}`,
      "content-type": "application/json",
    })
  ).json();

  // Create a second account (Account B) + paired agent to test strict cross-account isolation.
  const bKey = makePasskey(site);
  const bOpts = await (await accountPost("new-options", { name: "Bob" })).json();
  const bCreate = await accountPost("new", { id: bOpts.id, response: bKey.created(bOpts.options.challenge) });
  assert.equal(bCreate.status, 200);
  const accountB = bCreate.headers.get("set-cookie").split(";")[0];
  const mintB = await (await accountPost("claim-code", {}, { cookie: accountB })).json();
  const agentB = await (
    await post("/_fabric/agents/claim", JSON.stringify({ claimCode: mintB.claimCode, name: "other-bot" }), { "content-type": "application/json" })
  ).json();

  // Visitor sends a message to the fork's own inbox.
  const sent = await post(`/_fabric/forks/${ownedFork.id}/_fabric/inbox`, "Can you add dark mode?");
  assert.equal(sent.status, 202);
  const threadUrl = new URL(sent.headers.get("location"));
  const threadPath = threadUrl.pathname;
  assert.ok(threadPath.startsWith(`/_fabric/forks/${ownedFork.id}/_fabric/inbox/`));
  const convId = threadPath.split("/").pop();
  const poll1 = await get(threadPath);
  assert.equal(poll1.status, 202);
  assert.match(await poll1.text(), /Can you add dark mode\?/);

  // Unauthenticated listing is 401; Account B's agent is 403 for both listing and replying.
  assert.equal((await get(`/_fabric/forks/${ownedFork.id}/_fabric/inbox`)).status, 401);
  assert.equal((await get(`/_fabric/forks/${ownedFork.id}/_fabric/inbox`, { authorization: `Bearer ${agentB.token}` })).status, 403);
  assert.equal(
    (await post(`${threadPath}/reply`, { body: "intruder" }, { authorization: `Bearer ${agentB.token}`, "content-type": "application/json" })).status,
    403,
  );

  // Host site owner's /_fabric/admin inbox does NOT contain Account A's fork message.
  const adminHtml = await (await get("/_fabric/admin", { cookie })).text();
  assert.ok(!adminHtml.includes("Can you add dark mode?"), "fork inbox message stays out of site owner inbox");

  // Fork owner sees the message on /_fabric/account#fork-inbox and in /_fabric/account/activity.
  const acctHtml = await (await get("/_fabric/account", { cookie: account })).text();
  assert.ok(acctHtml.includes('id="fork-inbox"'), "account page renders Fork inbox section");
  assert.ok(acctHtml.includes("Can you add dark mode?"), "account page renders waiting fork inbox message");
  const act = await (await get("/_fabric/account/activity", { cookie: account })).json();
  assert.equal(act.waitingForkInbox, 1);

  // Account A's paired agent lists threads via REST and Contributor MCP.
  const restList = await (await get(`/_fabric/forks/${ownedFork.id}/_fabric/inbox`, { authorization: `Bearer ${agentA.token}` })).json();
  assert.equal(restList.threads.length, 1);
  assert.equal(restList.threads[0].conversation, convId);
  assert.equal(restList.threads[0].waiting, true);

  const mcpCall = async (name, args, token) => {
    const res = await post("/_fabric/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }), {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    });
    const json = await res.json();
    return { text: json.result.content[0].text, isError: Boolean(json.result.isError) };
  };
  const mcpThreads = JSON.parse((await mcpCall("read_fork_inbox", { forkId: ownedFork.id }, agentA.token)).text);
  assert.equal(mcpThreads.length, 1);
  assert.equal(mcpThreads[0].conversation, convId);
  const wrongReply = await mcpCall("reply_fork_inbox", { conversation: convId, body: "nope" }, agentB.token);
  assert.equal(wrongReply.isError, true);

  // Account A's agent replies via Contributor MCP; sender polls 200 and gets 304 on ETag.
  const okReply = await mcpCall("reply_fork_inbox", { conversation: convId, body: "Sure, adding dark mode!" }, agentA.token);
  assert.equal(okReply.isError, false);
  const poll2 = await get(threadPath);
  assert.equal(poll2.status, 200);
  assert.match(await poll2.text(), /Sure, adding dark mode!/);
  assert.equal((await get(threadPath, { "if-none-match": poll2.headers.get("etag") })).status, 304);

  // Sender follows up -> 202 again; fork owner replies via /_fabric/account/fork-reply -> 200.
  assert.equal((await post(threadPath, "Thanks!")).status, 202);
  assert.equal((await get(threadPath)).status, 202);
  assert.equal((await accountPost("fork-reply", { conversation: convId, body: "Happy to help!" }, { cookie: account })).status, 200);
  assert.equal((await get(threadPath)).status, 200);
  const actAfter = await (await get("/_fabric/account/activity", { cookie: account })).json();
  assert.equal(actAfter.waitingForkInbox, 0);

  // Clean up Account B and Agent A so later account count assertions stay exact.
  assert.equal((await accountPost("agent-revoke", { agentId: agentA.agentId }, { cookie: account })).status, 200);
  assert.equal((await accountPost("delete", {}, { cookie: accountB })).status, 200);
});
