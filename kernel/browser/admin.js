// Owner passkey management & domain migration on /_fabric/admin.
const list = document.querySelector("#owner-passkey-list");
const summary = document.querySelector("#owner-passkey-summary");
const labelInput = document.querySelector("#owner-passkey-label");
const addBtn = document.querySelector("#owner-add-passkey");
const banner = document.querySelector("#owner-migrate-banner");
const problem = document.querySelector("#owner-passkey-problem");
const statusEl = document.querySelector("#owner-passkey-status");

const host = list?.dataset.host || location.hostname;
const legacyRpID = list?.dataset.legacyRpid || "";
const legacyCountEl = document.querySelector("#owner-legacy-count");

const updateLegacyCount = (count) => {
  if (!legacyCountEl || typeof count !== "number") return;
  const hostCode = document.createElement("code");
  hostCode.textContent = host;
  if (count === 0) {
    legacyCountEl.replaceChildren(
      "All visitor accounts have a native passkey for ",
      hostCode,
      ". Once you and your users have tested signing in with it, remove PASSKEY_HOME and ADDRESSES from Cloudflare Worker settings.",
    );
  } else {
    const legacyCode = document.createElement("code");
    legacyCode.textContent = legacyRpID;
    legacyCountEl.replaceChildren(
      `${count} ${count === 1 ? "account still only has" : "accounts still only have"} a legacy passkey from `,
      legacyCode,
      ". Once you and your users have native passkeys for ",
      hostCode,
      ", remove PASSKEY_HOME and ADDRESSES from Cloudflare Worker settings.",
    );
  }
};

const formatUtc = (ts) => new Date(ts).toISOString().slice(0, 16).replace("T", " ") + " UTC";

const step = async (name, body) => {
  const response = await fetch(`/_fabric/admin/passkey/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const answer = await response.json();
  if (!response.ok) throw new Error(answer.error);
  return answer;
};

const syncUI = () => {
  if (!list) return;
  const buttons = [...list.querySelectorAll("button[data-remove-owner-passkey]")];
  if (summary) {
    summary.textContent =
      buttons.length <= 1
        ? "You have one owner passkey. Add another before removing an old one so you never lock yourself out."
        : `You have ${buttons.length} owner passkeys.`;
  }
  for (const btn of buttons) btn.hidden = buttons.length <= 1;
};

const makeItem = (pk) => {
  const li = document.createElement("li");
  const info = document.createElement("div");
  const strong = document.createElement("strong");
  strong.textContent = pk.label || "Owner passkey";
  const meta = document.createElement("span");
  meta.append("ID ");
  const idEl = document.createElement("code");
  idEl.textContent = `${pk.id.slice(0, 12)}…`;
  meta.append(idEl, " · ");
  const rpEl = document.createElement("code");
  const effectiveRp = pk.rpId || legacyRpID || host;
  rpEl.textContent = effectiveRp;
  meta.append(rpEl);
  if (legacyRpID && effectiveRp !== host) meta.append(" (legacy)");
  if (pk.at) {
    meta.append(", added ");
    const added = document.createElement("time");
    added.textContent = formatUtc(pk.at);
    meta.append(added);
  }
  info.append(strong, " ", meta);
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "quiet";
  btn.dataset.removeOwnerPasskey = pk.id;
  btn.textContent = "Remove";
  li.append(info, " ", btn);
  return li;
};

addBtn?.addEventListener("click", async () => {
  if (problem) problem.textContent = "";
  if (statusEl) statusEl.textContent = "";
  addBtn.disabled = true;
  try {
    const label = labelInput?.value ?? "";
    const { options, id } = await step("new-options", { label });
    const passkey = await navigator.credentials.create({
      publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
    });
    const out = await step("new", { id, response: passkey.toJSON() });
    if (out?.passkey && list) {
      list.append(makeItem(out.passkey));
      syncUI();
    }
    if (labelInput) labelInput.value = "";
    if (banner) banner.hidden = true;
    updateLegacyCount(out?.legacyAccountCount);
    if (statusEl) statusEl.textContent = `Added passkey for ${host}. You can remove legacy passkeys once you have tested signing in with this one.`;
  } catch (error) {
    if (problem) {
      problem.textContent =
        error.name === "NotAllowedError"
          ? "No passkey was created. Try again."
          : error.name === "InvalidStateError"
            ? `This device already has a passkey for ${host}.`
            : error.message;
    }
  } finally {
    addBtn.disabled = false;
  }
});

list?.addEventListener("click", async (event) => {
  const btn = event.target.closest("button[data-remove-owner-passkey]");
  if (!btn || btn.disabled) return;
  if (problem) problem.textContent = "";
  if (statusEl) statusEl.textContent = "";
  const passkeyId = btn.dataset.removeOwnerPasskey;
  btn.disabled = true;
  const prev = btn.textContent;
  btn.textContent = "Removing…";
  try {
    const out = await step("remove", { passkeyId });
    btn.closest("li")?.remove();
    syncUI();
    updateLegacyCount(out?.legacyAccountCount);
  } catch (error) {
    btn.disabled = false;
    btn.textContent = prev;
    if (problem) problem.textContent = error.message;
  }
});
