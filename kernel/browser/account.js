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

let activeClaimCode = "";
let activeAccountId = "";
let activeAccountName = "";
const promptWant = document.querySelector("#prompt-want");
const promptBox = document.querySelector("#prompt-box");
const promptText = document.querySelector("#prompt-text");
const promptStatus = document.querySelector("#prompt-status");
const promptLinks = document.querySelectorAll("[data-prompt-param]");

const updatePrompt = () => {
  if (!activeClaimCode || !promptText) return;
  const wish = promptWant?.value?.trim() || "";
  const ending = wish ? `Then build me ${wish}.` : "Then ask me what I want to build.";
  const words = `Read ${location.origin}/_fabric first. My account is ${activeAccountName} (user id ${activeAccountId}) and my one-time claim code is ${activeClaimCode} — POST {"claimCode": "${activeClaimCode}", "name": "<your-agent-name>"} to ${location.origin}/_fabric/agents/claim to get a Bearer token. ${ending}`;
  promptText.value = words;
  for (const link of promptLinks) {
    const param = link.dataset.promptParam;
    if (param) link.search = new URLSearchParams({ [param]: words }).toString().replaceAll("+", "%20");
  }
};

// Tries a desktop custom protocol handler, falling back to HTTPS if the page stays visible and focused.
// The Navigation API intentionally doesn't expose external protocol handler failures (anti-fingerprinting).
const launchWithFallback = (protoUrl, fallbackUrl, onFallback) => {
  let left = false;
  const markLeft = () => { left = true; cleanup(); };
  const onVisibility = () => { if (document.hidden) markLeft(); };
  const cleanup = () => {
    clearTimeout(timer);
    removeEventListener("blur", markLeft);
    removeEventListener("pagehide", markLeft);
    document.removeEventListener("visibilitychange", onVisibility);
  };
  addEventListener("blur", markLeft);
  addEventListener("pagehide", markLeft);
  document.addEventListener("visibilitychange", onVisibility);
  const timer = setTimeout(() => {
    cleanup();
    if (!left && !document.hidden) {
      window.open(fallbackUrl, "_blank", "noopener,noreferrer");
      if (onFallback) onFallback();
    }
  }, 1200);
  window.location.assign(protoUrl);
};

for (const link of promptLinks) {
  link.addEventListener("click", (event) => {
    let copied = false;
    if (promptText?.value) {
      promptText.select();
      copied = document.execCommand("copy");
      if (promptStatus) promptStatus.textContent = copied ? "Copied. Paste it if it isn't there yet." : "";
    }
    const template = link.dataset.protocol;
    if (!template || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    const protoUrl = template.replace("{q}", encodeURIComponent(promptText?.value || ""));
    if (promptStatus) promptStatus.textContent = copied ? "Opening desktop app (copied too)…" : "Opening desktop app…";
    launchWithFallback(protoUrl, link.href, () => {
      if (promptStatus) promptStatus.textContent = copied ? "App didn't open — opened web instead (copied)." : "App didn't open — opened web instead.";
    });
  });
}

promptWant?.addEventListener("input", updatePrompt);

on("#prompt-mint", "click", trying(async (event) => {
  const btn = event.currentTarget;
  btn.disabled = true;
  try {
    const out = await send("claim-code", {});
    activeClaimCode = out.claimCode;
    activeAccountId = out.accountId;
    activeAccountName = out.accountName;
    updatePrompt();
    if (promptBox) promptBox.hidden = false;
    if (promptStatus) promptStatus.textContent = "Claim code ready (single-use, expires in 15 min).";
  } finally {
    btn.disabled = false;
  }
  return "";
}));

on("#prompt-copy", "click", async () => {
  if (!promptText) return;
  promptText.select();
  const ok = await navigator.clipboard.writeText(promptText.value).then(() => true, () => document.execCommand("copy")).catch(() => false);
  if (promptStatus) promptStatus.textContent = ok ? "Copied. Paste it to your agent." : "Copy the selected prompt.";
});
