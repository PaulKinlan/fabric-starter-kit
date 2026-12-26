// The kernel's own pages. They hold no script but the files in kernel/browser/, and all that others wrote is escaped.
import type { Message, Pull, Version } from "./store.ts";
import type { Who } from "./sign-in.ts";

export const PROTOCOL = "https://fabric.stevekrouse.com/protocol";
export const escape = (value: unknown) => String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const when = (at: number) => `<time>${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC</time>`;

export function page(title: string, body: string, options: { status?: number; script?: string; headers?: HeadersInit } = {}): Response {
  const headers = new Headers(options.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "same-origin"); // Not no-referrer: forms would then say that they come from nowhere.
  headers.set("content-security-policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  return new Response(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escape(title)}</title>
<link rel="fabric" href="/_fabric">
<link rel="stylesheet" href="/_fabric/browser/style.css">
${options.script ? `<script type="module" src="/_fabric/browser/${options.script}"></script>` : ""}
</head>
<body>
<nav><a href="/">Back to the app</a> <a href="/_fabric/try">Try a change</a> <a href="/_fabric/changes">Changes</a> <a href="/_fabric/forks">Forks</a> <a href="/_fabric/account">Your account</a> <a href="/_fabric/admin">Owner</a></nav>
<main>
${body}
</main>
</body>
</html>`, { status: options.status ?? 200, headers });
}

const privacy = `<ul>
<li>This site keeps your name, the public half of your passkey, and what you put into the app.</li>
<li>It has no email address for you. When you make an account or sign in, it counts tries by network address, and uses each count for one day.</li>
<li>The app learns your name and a number for you that is different on every site.</li>
<li>The site's owner can read what you keep here. So can the app's code, and the owner decides what that code is.</li>
<li>What you share with others in the app is theirs to see. The app decides what that is.</li>
</ul>`;

const state = (pull: Pull) => (pull.status === "merged" ? `merged in version ${pull.version}` : pull.status);
const title = (note: string) => escape(note.trim().split("\n")[0].slice(0, 120) || "No note");

export const changesPage = (pulls: Pull[], versions: Version[]) => page("Changes", `<h1>Changes and forks</h1>
<p>Anyone can offer a change. Each one is also a fork: open it in your browser without asking anyone. If the owner agrees, it runs here with data of its own.</p>
<ul class="list">${pulls.map((pull) => `<li><a href="/_fabric/changes/${pull.id}">#${pull.id} ${title(pull.note)}</a> <span>${state(pull)}${pull.running ? ", running" : ""}</span></li>`).join("") || "<li>Nobody has offered a change yet.</li>"}</ul>
<h2>Versions</h2>
<p>This app keeps its own history. To take all of it with you: <code>git clone</code> this site's address.</p>
<ul class="list">${versions.map((version) => `<li>${version.id}. ${escape(version.note)} <span>${escape(version.by)}, ${when(version.at)}</span></li>`).join("")}</ul>`);

export const forksPage = (forks: Pull[]) => page("Forks", `<h1>Apps made from this one</h1>
<p>Each opens in your browser, and can't reach this site or your data. Strangers made them, so don't type anything private there.</p>
<ul class="list">${forks.filter((fork) => fork.status !== "closed").map((fork) => `<li><a href="/_fabric/try#change=${fork.id}">${title(fork.note)}</a> <span>${when(fork.at)}, <a href="/_fabric/changes/${fork.id}">its code</a></span></li>`).join("") || "<li>Nobody has made one yet.</li>"}</ul>`);

const diffs = (diff: Record<string, string>) => Object.entries(diff).map(([path, text]) => `<h3><code>${escape(path)}</code></h3><pre>${text.split("\n").map((line) => `<span class="${line[0] === "+" ? "added" : line[0] === "-" ? "removed" : ""}">${escape(line)}</span>`).join("\n")}</pre>`).join("");

export const changePage = (pull: Pull & { diff: Record<string, string> }) => page(`Change ${pull.id}`, `<h1>#${pull.id} ${title(pull.note)}</h1>
<p>${state(pull)}. From ${escape(pull.by)}, ${when(pull.at)}, for version ${pull.base}.</p>
${pull.answer ? `<blockquote>${escape(pull.answer)}</blockquote>` : ""}
<div class="words">${escape(pull.note)}</div>
${pull.words ? "" : `<p class="actions"><a class="button" href="/_fabric/try#change=${pull.id}">Open this fork in your browser</a>${pull.running ? ` <a class="button" href="/_fabric/forks/${pull.id}/">Open the fork running here</a>` : ""}</p>
${pull.deployOnly.length ? "<p>Part of this is outside <code>app/</code>, so it only takes effect with a deploy.</p>" : ""}`}
${diffs(pull.diff)}`);

const button = (name: string, value: string, label: string, kind = "") => `<button name="${name}" value="${value}"${kind && ` class="${kind}"`}>${label}</button>`;

const review = (pull: Pull & { diff: Record<string, string> }) => `<details${pull.status === "open" ? " open" : ""}><summary>#${pull.id} ${title(pull.note)} <span>${state(pull)}${pull.running ? ", running" : ""}</span></summary>
<div class="words">${escape(pull.note)}</div>
${pull.deployOnly.length ? `<p>${escape(pull.deployOnly.join(", "))} can only change with a deploy. Take the change into your repository, then mark this as accepted.</p>` : ""}
${pull.words ? "" : `<p><a href="/_fabric/try#change=${pull.id}">Open it in your browser</a>${pull.running ? `, or <a href="/_fabric/forks/${pull.id}/">as it runs here</a>` : ""}</p>`}
${diffs(pull.diff)}
<form method="post" action="/_fabric/admin/pull"><input type="hidden" name="id" value="${pull.id}"><input type="hidden" name="revision" value="${escape(pull.revision ?? "")}">
${pull.status === "open" ? `<label>Answer, which everyone can read (optional)<textarea name="answer" rows="2"></textarea></label><div class="actions">${pull.words || pull.deployOnly.length ? "" : button("action", "merge", "Merge", "main")} ${pull.words ? "" : pull.running ? button("action", "stop", "Stop the fork") : button("action", "run", "Run as a fork")} ${button("action", "accept", "Mark as accepted")} ${button("action", "close", "Close")}</div>` : pull.status === "merged" ? "" : `<div class="actions">${button("action", "reopen", "Reopen")}</div>`}
</form></details>`;

export interface AdminView {
  who: Who; access: boolean; done: string; pulls: (Pull & { diff: Record<string, string> })[]; forks: (Pull & { diff: Record<string, string> })[]; versions: Version[];
  inbox: { conversation: string; waiting: boolean; messages: Message[] }[]; agents: { id: string; name: string; at: number }[]; accounts: { id: string; name: string; at: number }[]; people: number;
}
export const adminPage = ({ who, access, done, pulls, forks, versions, inbox, agents, accounts, people }: AdminView) => page("Owner", `<h1>Owner</h1>
<form method="post" action="/_fabric/admin/sign-out" class="actions"><span>Signed in as <strong>${escape(who.name)}</strong></span> ${access ? `<a href="/cdn-cgi/access/logout">Sign out</a>` : `<button>Sign out</button>`}</form>
${done ? `<p role="status" class="done">${escape(done)}</p>` : ""}
<p class="actions"><a class="button" href="/_fabric/try?owner">Edit the app</a></p>
<h2>Pull requests</h2>
${pulls.map(review).join("") || "<p>None yet.</p>"}
<h2>Forks</h2>
<p>Apps that others made from this one. They run in their visitors' browsers, and not on this server unless you say so. Merging one puts it in place of the live app.</p>
${forks.map(review).join("") || "<p>None yet.</p>"}
<h2>Inbox</h2>
${inbox.map(({ conversation, waiting, messages }) => `<details${waiting ? " open" : ""}><summary>${title(messages[0].body)} <span>${waiting ? "waiting for you" : "answered"}</span></summary>
${messages.map((message) => `<div class="words"><strong>${escape(message.by)}</strong> ${when(message.at)}\n${escape(message.body)}</div>`).join("")}
<form method="post" action="/_fabric/admin/reply"><input type="hidden" name="conversation" value="${escape(conversation)}"><label>Reply<textarea name="body" rows="3" required></textarea></label><button class="main">Reply</button></form></details>`).join("") || "<p>No messages yet.</p>"}
<h2>Versions</h2>
<ul class="list">${versions.map((version, i) => `<li><form method="post" action="/_fabric/admin/undo">${version.id}. ${escape(version.note)} <span>${escape(version.by)}, ${when(version.at)}</span> ${i < versions.length - 1 && version.by !== "deploy" ? button("id", String(version.id), "Undo") : ""}</form></li>`).join("")}</ul>
<h2>People</h2>
<p>${people === 1 ? "1 person has" : `${people} people have`} an account. They look after it themselves, with a passkey.</p>
${accounts.length ? `<details><summary>Newest accounts</summary><ul class="list">${accounts.map((account) => `<li><form method="post" action="/_fabric/admin/account-remove">${escape(account.name)} <span>since ${when(account.at)}</span> ${button("id", account.id, "Delete with its data")}</form></li>`).join("")}</ul></details>` : ""}
<h2>Your agents</h2>
${access ? "<p>Agents use the Access service token, at <code>/_fabric/admin/mcp</code>.</p>" : `<p>An agent with a key can use the tools at <code>/_fabric/admin/mcp</code>: read, answer, close and make forks.</p>
<ul class="list">${agents.map((agent) => `<li><form method="post" action="/_fabric/admin/agent-remove">${escape(agent.name)} <span>since ${when(agent.at)}</span> ${button("id", agent.id, "Take the key back")}</form></li>`).join("")}</ul>
<form method="post" action="/_fabric/admin/agent"><label>Name of a new agent<input name="name" required maxlength="60"></label><button>Make a key</button></form>`}`);

export const accountPage = (host: string, me: { name: string; passkeys: number } | null) => page("Your account", me ? `<h1>${escape(me.name)}</h1>
<p>You're signed in at ${escape(host)}. <button id="leave">Sign out</button></p>
<p id="problem" role="alert"></p>
<h2>Passkeys</h2>
<p>${me.passkeys === 1 ? "You have one passkey. If you lose it, nobody can let you back in, so add another on a second device." : `You have ${me.passkeys} passkeys.`}</p>
<p><button id="another">Add a passkey</button></p>
<h2>Your data</h2>
<p><a class="button" href="/_fabric/account/data" download>Download everything about you</a></p>
<form id="bring"><label>Bring in a file you downloaded here or from another copy of this app<input type="file" name="file" accept="application/json" required></label><button>Bring it in</button></form>
<h2>Name</h2>
<form id="rename"><label>What others see<input name="name" required maxlength="40" value="${escape(me.name)}" autocomplete="nickname"></label><button>Change it</button></form>
<h2>Privacy</h2>
${privacy}
<h2>Delete this account</h2>
<form id="delete"><label class="check"><input type="checkbox" required> Delete my account and my data. This can't be undone.</label><button>Delete it</button></form>` : `<h1>Your account</h1>
<p>No password and no email address. Your phone or computer keeps a passkey, and opens it with your fingerprint, face or PIN.</p>
<p id="problem" role="alert"></p>
<div class="columns"><form id="make"><h2>New here</h2><label>Your name, as others will see it<input name="name" required maxlength="40" autocomplete="nickname"></label><button class="main">Make an account</button></form>
<div><h2>Been here before</h2><p><button id="enter">Sign in with your passkey</button></p></div></div>
<h2>Privacy</h2>
${privacy}`, { script: "account.js" });

export const signInPage = (access: boolean, { hasOwner, canSetUp }: { hasOwner: boolean; canSetUp: boolean }) => page("Owner", access
  ? "<h1>Owner</h1><p>This page needs the owner's Cloudflare Access sign-in, and this request came without a valid one.</p>"
  : `<h1>Owner</h1>
${hasOwner ? `<p><button id="sign-in" class="main">Sign in with a passkey</button></p>` : ""}
${canSetUp ? `<form id="set-up"><h2>${hasOwner ? "Add another passkey" : "Make this site yours"}</h2>
<label>Setup code<input name="code" type="password" required autocomplete="off"></label>
${hasOwner ? "" : `<label>Your name, as people will see it<input name="name" required maxlength="40" autocomplete="nickname"></label>`}
<button class="main">Create a passkey</button></form>` : hasOwner ? "<p>Lost your passkey? Set the secret <code>SETUP_CODE</code> to something new, then come back here.</p>" : "<p>Nobody owns this site yet. Set the secret <code>SETUP_CODE</code> to at least 12 random characters, then come back here.</p>"}
<p id="problem" role="alert"></p>`, { status: access ? 403 : 401, script: "sign-in.js" });

export const tryPage = () => page("Try a change", `<h1 id="name">Try a change</h1>
<p id="about">This is a fork of the app that runs inside your browser. Nobody else sees it until you share it.</p>
<p class="actions" id="visiting" hidden><button id="edit-it">Change it</button> <button id="share-it">Copy the link</button> <span role="status"></span></p>
<div class="bench">
<form id="edit">
<label>File <select name="path"></select></label>
<label>Code <textarea name="text" rows="18" spellcheck="false" autocapitalize="off" autocomplete="off"></textarea></label>
<div class="actions"><button class="main" name="do" value="run">Run it</button> <button name="do" value="link">Copy a link to this fork</button></div>
<label>What did you change, and why?<input name="note" maxlength="200"></label>
<div class="actions"><button name="do" value="offer">Offer it as a pull request</button> <button name="do" value="publish" id="publish" hidden>Publish it now</button></div>
<p id="say" role="status"></p>
</form>
<iframe id="fork" title="Your fork, running" sandbox="allow-scripts allow-forms" src="/_fabric/browser/fork.html"></iframe>
</div>`, { script: "try.js" });
