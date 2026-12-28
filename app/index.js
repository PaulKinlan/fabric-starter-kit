// The first page of a new site. It is blank on purpose: it says how to get an app here, and the app then takes its place.
// AGENTS.md has the rules for this folder. examples/garden/ is a small app that uses all of them.
// @ts-check
import page from "./page.html";
import style from "./style.css";
import script from "./copy.txt";
import favicon from "./favicon.svg";
import manifest from "./manifest.webmanifest";

/** What the app serves besides its page: the file's text, and the type to serve it as. @type {Record<string, [string, string]>} */
const files = {
  "/style.css": [style, "text/css; charset=utf-8"],
  "/copy.js": [script, "text/javascript; charset=utf-8"],
  "/favicon.svg": [favicon, "image/svg+xml; charset=utf-8"],
  "/manifest.webmanifest": [manifest, "application/manifest+json; charset=utf-8"],
};
/** @param {unknown} value */
const escape = (value) => String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export default {
  /**
   * Answers a request. The kernel hands the second argument: `user` is the visitor (see app-env.d.ts) or null, and there is
   * nothing else to reach — no network, no secrets, no storage but what the kernel gives an app.
   * @param {Request} request
   * @param {{ user?: User | null }} env
   */
  async fetch(request, { user: someone } = {}) {
    // A fork in a browser has a "You" that no account belongs to, so nothing here can make a code for it.
    const user = /^[0-9a-f-]{36}$/.test(someone?.id ?? "") ? someone : null;
    const { origin, pathname } = new URL(request.url);
    if (pathname === "/favicon.ico") return Response.redirect(`${origin}/favicon.svg`, 302);
    if (Object.hasOwn(files, pathname)) return new Response(files[pathname][0], { headers: { "content-type": files[pathname][1] } });
    if (pathname === "/") {
      const accountBar = user
        ? `<div class="account-bar"><p>Signed in as <strong>${escape(user.name)}</strong> · ID <code>${escape(user.id)}</code> · <a href="/_fabric/account">Account &amp; agents</a></p><p class="account-why">Your passkey stays in this browser. You can pair multiple agents at once (up to 20) — each pairs in 2 steps, or 1 step with a one-time claim code generated right here.</p><p class="claim-actions"><button type="button" id="mint-claim" class="inline-btn">Generate one-time agent claim code</button> <span id="claim-status" role="status"></span></p></div>`
        : `<p class="account-bar">Not signed in · <a href="/_fabric/account?back=/">Sign in with a passkey</a> to publish forks under your name (reading and browser-only forks at <a href="/_fabric/try">/_fabric/try</a> need no account).</p>`;
      const prompt = user
        ? `Read ${origin}/_fabric first (use curl/HTTP for POST and Bearer requests, not a read-only browser tool; if you cannot POST, output a JSON bundle for ${origin}/_fabric/try#import). I am signed in as ${user.name} (user id ${user.id}) — pair by POSTing {"name": "<your-agent-name>", "accountId": "${user.id}"} to ${origin}/_fabric/agents/register. Then build me …`
        : `Read ${origin}/_fabric first. It says how to build and share an app with the Fabric protocol (use curl/HTTP for POST requests, or output a JSON bundle for ${origin}/_fabric/try#import if you are browser-only). Then build me …`;
      const html = page
        .replaceAll("{{site}}", () => origin)
        .replace("{{signed_in}}", () => (user ? "1" : "0"))
        .replace("{{account_bar}}", () => accountBar)
        .replace("{{prompt}}", () => escape(prompt));
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    return new Response("Not found", { status: 404 });
  },
};
