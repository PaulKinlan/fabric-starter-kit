// The first page of a new site. It is blank on purpose: it says how to get an app here, and the app then takes its place.
// AGENTS.md has the rules for this folder. examples/garden/ is a small app that uses all of them.
import page from "./page.html";
import style from "./style.css";
import script from "./copy.txt";
import favicon from "./favicon.svg";
import manifest from "./manifest.webmanifest";

const files = {
  "/style.css": [style, "text/css; charset=utf-8"],
  "/copy.js": [script, "text/javascript; charset=utf-8"],
  "/favicon.svg": [favicon, "image/svg+xml; charset=utf-8"],
  "/manifest.webmanifest": [manifest, "application/manifest+json; charset=utf-8"],
};
const escape = (value) => String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export default {
  async fetch(request, { user } = {}) {
    const { origin, pathname } = new URL(request.url);
    if (pathname === "/favicon.ico") return Response.redirect(`${origin}/favicon.svg`, 302);
    if (Object.hasOwn(files, pathname)) return new Response(files[pathname][0], { headers: { "content-type": files[pathname][1] } });
    if (pathname === "/") {
      const accountBar = user
        ? `<div class="account-bar"><p>Signed in as <strong>${escape(user.name)}</strong> · ID <code>${escape(user.id)}</code> · <a href="/_fabric/account">Account &amp; agents</a></p><p class="account-why">Your passkey stays in this browser. You can pair multiple agents at once (up to 20) — each pairs in 2 steps automatically, or generate a 1-step pairing code right here so it connects and publishes immediately.</p><p class="claim-actions"><button type="button" id="mint-claim" class="inline-btn">Generate one-time pairing code</button> <button type="button" id="clear-claim" class="inline-btn quiet" hidden>Use 2-step pairing</button> <span id="claim-status" class="claim-status" role="status"></span></p><p id="claim-active" class="claim-active" hidden></p></div>`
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
