// The first page of a new site. It is blank on purpose: it says how to get an app here, and the app then takes its place.
// AGENTS.md has the rules for this folder. examples/garden/ is a small app that uses all of them.
import page from "./page.html";
import style from "./style.css";
import script from "./copy.txt";

const files = { "/style.css": [style, "text/css"], "/copy.js": [script, "text/javascript"] };

export default {
  async fetch(request) {
    const { origin, pathname } = new URL(request.url);
    if (Object.hasOwn(files, pathname)) return new Response(files[pathname][0], { headers: { "content-type": files[pathname][1] } });
    if (pathname === "/") return new Response(page.replaceAll("{{site}}", origin), { headers: { "content-type": "text/html; charset=utf-8" } });
    return new Response("Not found", { status: 404 });
  },
};
