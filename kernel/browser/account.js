// Passkeys, connected agents, and data on the account page.
const problem = document.querySelector("#problem"), on = (id, event, work) => document.querySelector(id)?.addEventListener(event, work);
const qs = new URLSearchParams(location.search);
const claimParam = qs.get("claim");
const back = qs.get("back") ?? (claimParam ? `/_fabric/account?claim=${encodeURIComponent(claimParam)}` : "/");
const home = /^\/(?![/\\])/.test(back) ? back : "/"; // Never to another site.
const send = async (step, body) => {
  const response = await fetch(`/_fabric/account/${step}`, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body ?? {}) });
  const answer = await response.json();
  if (!response.ok) throw new Error(answer.error);
  return answer;
};
const trying = (work, next) => async (event) => {
  event.preventDefault();
  problem.textContent = "";
  try { const said = await work(event); if (next) location.assign(next); else if (said) problem.textContent = said; } catch (error) {
    problem.textContent = error.name === "SecurityError" ? "This browser can't use the site's passkeys at this address. Open the site's first address instead." : error.name === "NotAllowedError" ? "No passkey was used. Try again." : error.name === "InvalidStateError" ? "This device already has a passkey for the account." : error.message;
  }
};
const create = async (body) => {
  const { options, id } = await send("new-options", body);
  const passkey = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) });
  await send("new", { id, response: passkey.toJSON() });
};

on("#make", "submit", trying((event) => create(Object.fromEntries(new FormData(event.target))), home));
on("#enter", "click", trying(async () => {
  const { options, id } = await send("options");
  const passkey = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options) });
  await send("check", { id, response: passkey.toJSON() });
}, home));
on("#another", "click", trying(async () => { await create({}); return "Added. Either passkey opens this account now."; }));
on("#rename", "submit", trying((event) => send("name", Object.fromEntries(new FormData(event.target))), "/_fabric/account"));
on("#bring", "submit", trying(async (event) => {
  const { kept } = await send("import", await event.target.elements.file.files[0].text());
  return `Brought in ${kept} ${kept === 1 ? "entry" : "entries"}.`;
}));
on("#leave", "click", trying(() => send("sign-out"), "/"));
on("#delete", "submit", trying(() => send("delete"), "/"));

on("#agent-approve", "click", trying(async (event) => {
  const card = document.querySelector("#agent-claim-card");
  const claimId = card?.dataset.claimId;
  if (!claimId) return "";
  event.currentTarget.disabled = true;
  const out = await send("agent-approve", { claimId });
  const box = document.querySelector("#agent-claim-result");
  const codeEl = document.createElement("code");
  codeEl.textContent = out.code;
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.textContent = "Copy code";
  copyBtn.addEventListener("click", async () => {
    await navigator.clipboard.writeText(out.code).catch(() => {});
    copyBtn.textContent = "Copied";
  });
  box.replaceChildren("Approved. Give this confirmation code to your agent: ", codeEl, " ", copyBtn);
  return "";
}));

on("#agent-create", "submit", trying(async (event) => {
  const data = Object.fromEntries(new FormData(event.target));
  const out = await send("agent-create", { name: data.name });
  const box = document.querySelector("#agent-created");
  const tokenEl = document.createElement("code");
  tokenEl.textContent = out.token;
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.textContent = "Copy token";
  copyBtn.addEventListener("click", async () => {
    await navigator.clipboard.writeText(out.token).catch(() => {});
    copyBtn.textContent = "Copied";
  });
  box.replaceChildren(`Token for ${out.agentName} (shown once — pass as Authorization: Bearer): `, tokenEl, " ", copyBtn);
  event.target.reset();
  return "";
}));

for (const btn of document.querySelectorAll("[data-revoke-agent]")) {
  btn.addEventListener("click", trying(async () => {
    await send("agent-revoke", { agentId: btn.dataset.revokeAgent });
    location.assign("/_fabric/account#agents");
  }));
}
