// The app. Everything in this folder is stored by the site itself: change it at /_fabric/try, or through a pull request.
//
// The rules that let the same code run live, in a fork on this server and in a fork inside a visitor's browser:
// - Answer requests with fetch(request, { store }). Nothing else is available: no network, no secrets, no Node.
// - Keep data in `store`: get(key), put(key, value), delete(key) and list(prefix), which gives [key, value] pairs. All are async.
// - Write addresses without a leading slash. The kernel adds a <base> that points at where this copy starts.
import page from "./page.html";
import style from "./style.css";

const PLANTS = ["🌱", "🌷", "🌻", "🌵", "🍄", "🌿", "🪻", "🌳"];
const MOST = 150;

const html = (body) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });

export default {
  async fetch(request, { store }) {
    const { pathname } = new URL(request.url);

    if (pathname === "/style.css") return new Response(style, { headers: { "content-type": "text/css" } });

    if (pathname === "/plant" && request.method === "POST") {
      const all = await store.list("plant:");
      if (all.length >= MOST) await store.delete(all[0][0]);
      const plant = PLANTS[Math.floor(Math.random() * PLANTS.length)];
      await store.put(`plant:${String(Date.now()).padStart(15, "0")}-${crypto.randomUUID().slice(0, 8)}`, plant);
      return new Response(null, { status: 303, headers: { location: "./" } });
    }

    if (pathname === "/" && request.method === "GET") {
      const plants = (await store.list("plant:")).map(([, plant]) => `<li>${plant}</li>`);
      return html(page.replace("{{plants}}", plants.join("")).replace("{{count}}", String(plants.length)));
    }

    return new Response("Not found", { status: 404 });
  },

  // What a copy of this app may have besides its code. It is public, so leave out anything private.
  async share({ store }) {
    return { plants: await store.list("plant:") };
  },

  // Puts what share() gave into a new copy.
  async seed({ plants = [] }, { store }) {
    for (const [key, plant] of plants) await store.put(key, plant);
  },
};
