// The first page of a new site. It is blank on purpose: it says how to get an app here, and the app then takes its place.
// AGENTS.md has the rules for this folder. examples/garden/ is a small app that uses all of them.
import page from "./page.html";
import style from "./style.css";
import script from "./copy.txt";

const files = { "/style.css": [style, "text/css"], "/copy.js": [script, "text/javascript"] };
const escape = (value) => String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export default {
  async fetch(request, { user } = {}) {
    const { origin, pathname } = new URL(request.url);
    if (Object.hasOwn(files, pathname)) return new Response(files[pathname][0], { headers: { "content-type": files[pathname][1] } });
    if (pathname === "/") {
      const accountBar = user
        ? `<p class="account-bar">Signed in as <strong>${escape(user.name)}</strong> · ID <code>${escape(user.id)}</code> · <a href="/_fabric/account#prompt">Generate one-time agent claim code</a></p>`
        : `<p class="account-bar">Not signed in · <a href="/_fabric/account?back=/">Sign in with a passkey</a> to include your account ID or generate a one-time agent claim code before publishing.</p>`;
      const prompt = user
        ? `Read ${origin}/_fabric first. It says how to build and share an app with the Fabric protocol. I am signed in as ${user.name} (user id ${user.id}) — pair with my account at ${origin}/_fabric/agents/register (or ask me for a one-time claim code from ${origin}/_fabric/account#prompt). Then build me …`
        : `Read ${origin}/_fabric first. It says how to build and share an app with the Fabric protocol. Then build me …`;
      const html = page
        .replaceAll("{{site}}", () => origin)
        .replace("{{account_bar}}", () => accountBar)
        .replace("{{prompt}}", () => escape(prompt));
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    return new Response("Not found", { status: 404 });
  },
};
