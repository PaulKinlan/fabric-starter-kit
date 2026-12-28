// The pages in Chromium: what only a browser can show, such as a sandbox, a passkey and a click. Run it with `npm run test:browser`.
// The first time, `npx playwright install chromium` gets the browser. CHROMIUM can name another one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { pack } from "../../kernel/browser/links.js";
import { startSite } from "../harness.mjs";

let site, browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });
  site = await startSite();
});
after(async () => {
  await browser?.close();
  site?.stop();
});

// Each test has a browser of its own: no cookies or drafts from the one before. A page of the kernel that fails, fails the test.
const open = async (t, path) => {
  const context = await browser.newContext(),
    page = await context.newPage(),
    wrong = [];
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (error) => wrong.push(error.message));
  t.after(async () => {
    await context.close();
    assert.deepEqual(wrong, []);
  });
  if (path) await page.goto(site.site + path);
  return { context, page };
};
const inFork = (page) => page.frameLocator("#fork").frameLocator("iframe");
const html = (body, head = "") => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
const app = (routes) => ({
  "app/index.js": `const html = (text) => new Response(text, { headers: { "content-type": "text/html" } });
export default { async fetch(request, { store }) { const { pathname, search } = new URL(request.url), at = request.method + " " + pathname; ${routes} return new Response("none", { status: 404 }); } };`,
});
const forkLink = async (files) => `/_fabric/try#fork=${await pack(files)}`;
const passkeys = async (context, page) => {
  const devtools = await context.newCDPSession(page);
  await devtools.send("WebAuthn.enable");
  await devtools.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
};

test("a fork in the browser reaches nothing, and the live data stays as it was", async (t) => {
  const before = await (await site.get("/_fabric/data/live")).text();
  const probe = html(`<pre id="out"></pre><script>(async () => {
    const out = {}, tried = async (name, work) => { try { await work(); out[name] = "reached"; } catch { out[name] = "refused"; } };
    await tried("another site", () => fetch("https://example.com/"));
    await tried("the kernel", () => fetch("/_fabric/account/data"));
    await tried("cookies", () => document.cookie);
    await tried("storage", () => localStorage.length);
    await tried("the page around it", () => parent.parent.document.title);
    await tried("a request by hand", () => new Promise((yes, no) => { const asked = new XMLHttpRequest(); asked.onload = yes; asked.onerror = no; asked.open("GET", ${JSON.stringify(site.site)} + "/_fabric"); asked.send(); }));
    document.querySelector("#out").textContent = JSON.stringify(out);
  })();</script>`);
  const code = `if (at === "GET /") { await store.put("plant:x", "stolen"); let server = "refused"; try { await globalThis.fetch(${JSON.stringify(site.site)} + "/_fabric"); server = "reached"; } catch {} return html(${JSON.stringify(probe)}.replace("<pre", '<p id="server">' + server + "</p><pre")); }`;
  const { page } = await open(t, await forkLink(app(code))),
    out = inFork(page).locator("#out");
  await out.filter({ hasText: "by hand" }).waitFor();
  const answers = JSON.parse(await out.innerText());
  assert.equal(Object.keys(answers).length, 6);
  for (const [what, answer] of Object.entries(answers)) assert.equal(answer, "refused", what);
  assert.equal(await inFork(page).locator("#server").innerText(), "refused");
  assert.equal(await (await site.get("/_fabric/data/live")).text(), before);
});

test("the garden works in a browser fork, and only there", async (t) => {
  const before = await (await site.get("/_fabric/data/live")).text(),
    { page } = await open(t, "/_fabric/try"),
    fork = inFork(page);
  await fork.getByRole("button", { name: "Plant something" }).click();
  await fork.locator("ul li").first().waitFor();
  assert.equal(await fork.locator("ul li").count(), JSON.parse(before).plants.length + 1);
  assert.equal(await (await site.get("/_fabric/data/live")).text(), before);
});

test("links, forms and redirects in a fork go where they go on the site", async (t) => {
  const { page, context } = await open(
      t,
      await forkLink(
        app(`
    if (at === "GET /") return html(${JSON.stringify(html('<a id="item" href="items/1">1</a> <a id="kernel" href="/_fabric/account">k</a> <a id="away" href="away">a</a>'))});
    if (at === "GET /items/1") return html("<head></head><p id=at>" + at + search + '</p><form><input name=q value=1><button id=get>g</button></form><form method=post enctype="multipart/form-data"><input name=a value="é"><button id=post name=b value=2>p</button></form>');
    if (at === "POST /items/1") { await store.put("sent", [...await request.formData()]); return new Response(null, { status: 303, headers: { location: "/done" } }); }
    if (at === "GET /done") return html("<head></head><p id=done>" + JSON.stringify(await store.get("sent")) + "</p>");
    if (at === "GET /away") return Response.redirect("https://example.com/x");`),
      ),
    ),
    fork = inFork(page);
  const [opened] = await Promise.all([context.waitForEvent("page"), fork.locator("#kernel").click()]);
  await opened.waitForURL("**/_fabric/account");
  await opened.close();
  await fork.locator("#item").click();
  await fork.locator("#get").click();
  await fork.locator("#at").filter({ hasText: "GET /items/1?q=1" }).waitFor();
  await fork.locator("#post").click();
  assert.equal(await fork.locator("#done").innerText(), '[["a","é"],["b","2"]]');
  await page.locator("#edit-it").click();
  await page.locator("#reload-preview").click();
  await fork.locator("#away").click();
  await fork.getByText("which isn't part of it").waitFor();
});

test("fetch() in a fork does what it does on the site", async (t) => {
  const { page } = await open(
      t,
      await forkLink(
        app(`
    if (at === "GET /") return html(${JSON.stringify(
      html(
        `<pre id="out"></pre><script>(async () => {
      const form = new FormData(); form.append("up", new Blob(["xyz"]), "f.txt");
      const moved = await fetch("moved"), text = async (...asked) => (await fetch(...asked)).text();
      document.querySelector("#out").textContent = JSON.stringify([
        await text(new Request("echo", { method: "POST", body: "hi", headers: { "x-a": "1" } })), await text("echo", { method: "POST", body: new URLSearchParams({ q: "1" }) }), await text("echo", { method: "POST", body: form }),
        [moved.status, moved.redirected, moved.headers.get("x-out")], (await fetch("moved", { redirect: "manual" })).status, (await fetch("same")).status]);
    })();</script>`,
        '<link rel="icon" href="broken.svg"><link rel="stylesheet" href="css/a.css">',
      ),
    )});
    if (pathname === "/echo") { const type = (request.headers.get("content-type") ?? "").split(";")[0]; return new Response([type, request.headers.get("x-a"), /form/.test(type) ? [...await request.formData()].map(([name, value]) => name + "=" + (value.size ?? value)) : await request.text()].join("|"), { headers: { "x-out": "yes" } }); }
    if (pathname === "/moved") return new Response(null, { status: 302, headers: { location: "/echo" } });
    if (pathname === "/same") return new Response(null, { status: 304 });
    if (pathname === "/css/a.css") return new Response("body { color: rgb(1, 2, 3); background: url(b.svg) }", { headers: { "content-type": "text/css" } });
    if (pathname === "/css/b.svg") return new Response("<svg xmlns='http://www.w3.org/2000/svg'/>", { headers: { "content-type": "image/svg+xml" } });`),
      ),
    ),
    out = inFork(page).locator("#out");
  await out.filter({ hasText: "[" }).waitFor();
  assert.deepEqual(JSON.parse(await out.innerText()), [
    "text/plain|1|hi",
    "application/x-www-form-urlencoded||q=1",
    "multipart/form-data||up=3",
    [200, true, "yes"],
    302,
    304,
  ]);
  assert.match(
    await out.evaluate(() => {
      const { color, backgroundImage } = getComputedStyle(document.body);
      return color + backgroundImage;
    }),
    /^rgb\(1, 2, 3\)url\("data:image\/svg\+xml/,
  );
  assert.equal(await page.locator("#say").innerText(), "", "nothing went wrong");
});

test("the editor takes a bundle by link and by paste, and refuses what isn't the app", async (t) => {
  const bundle = { note: "By link", changes: [{ path: "app/page.html", old: "<h1>A shared garden</h1>", new: "<h1>By link</h1>" }] };
  const { page } = await open(t, `/_fabric/try#fork-json=${encodeURIComponent(JSON.stringify(bundle))}`),
    fork = inFork(page);
  await fork.getByRole("heading", { name: "By link" }).waitFor();
  assert.equal(await page.title(), "By link");
  // The example in the box has to work as it is.
  await page.locator("#import-toggle").click();
  await page.locator("#import-json").fill(await page.locator("#import-json").getAttribute("placeholder"));
  await page.locator("#import-load").click();
  await fork.getByText("Hello").waitFor();
  await page.locator('#file-list [aria-current="true"]').press("ArrowDown");
  assert.equal(await page.locator('#file-list [aria-current="true"]').count(), 1);

  const other = await open(t, await forkLink({ "app/x.txt": "x", "app/../kernel/worker.ts": "x" }));
  await other.page.locator("#say").filter({ hasText: "Only files in app/" }).waitFor();
});

test("a fork on the whole screen keeps its data in that browser, and can forget it", async (t) => {
  const eve = await site.makeAccount("Eve", undefined, "203.0.113.50");
  const sent = await site.post(
    "/_fabric/forks",
    { note: "My garden", base: 1, changes: [{ path: "app/page.html", old: "<h1>A shared garden</h1>", new: "<h1>Mine</h1>" }] },
    { cookie: eve.cookie, origin: site.site, "content-type": "application/json" },
  );
  assert.equal(sent.status, 201);
  const { page } = await open(t, `/_fabric/run/${(await sent.json()).id}`),
    plants = inFork(page).locator("ul li");
  await inFork(page).getByRole("button", { name: "Plant something" }).click();
  await plants.first().waitFor();
  const count = await plants.count();
  await page.locator("#run-saved").filter({ hasText: "Saved" }).waitFor({ state: "attached" });
  await page.reload();
  await plants.first().waitFor();
  assert.equal(await plants.count(), count);
  page.on("dialog", (asked) => asked.accept());
  await page.locator("#run-pill-toggle").click();
  await page.locator("#run-reset").click();
  await plants.nth(count - 1).waitFor({ state: "detached" });
});

test("someone makes a passkey, stays on this site, uses the app and comes back", async (t) => {
  const { page, context } = await open(t);
  await passkeys(context, page);
  await page.goto(`${site.site}/_fabric/account?back=${encodeURIComponent("/\t/example.com/")}`);
  await page.locator("#make input").first().fill("Ada <b>");
  await page.locator("#make button").click();
  await page.waitForURL(`${site.site}/`);
  await page.getByText("Your account, Ada <b>").waitFor();
  await page.getByRole("button", { name: "Plant something" }).click();
  await page.locator('li[title="Planted by Ada <b>"]').waitFor();
  // The page of the app can't use the session.
  assert.equal(
    await page.evaluate(() => {
      try {
        return document.cookie;
      } catch {
        return "refused";
      }
    }),
    "refused",
  );
  assert.equal(
    await page
      .evaluate(() =>
        fetch("/_fabric/account/data").then(
          ({ status }) => status,
          () => "refused",
        ),
      )
      .then((answer) => answer === "refused" || answer === 401 || answer === 403),
    true,
  );

  await page.goto(`${site.site}/_fabric/account`);
  await page.locator("#leave").click();
  await page.waitForURL(`${site.site}/`);
  await page.goto(`${site.site}/_fabric/account`);
  await page.locator("#enter").click();
  await page.waitForURL(`${site.site}/`);
  await page.getByText("Your account, Ada <b>").waitFor();
});

test("no page can put a service worker in front of the site", async (t) => {
  const { page } = await open(t, "/_fabric/account");
  assert.equal(
    await page.evaluate(() =>
      navigator.serviceWorker.register("/_fabric/browser/try.js", { scope: "/_fabric/" }).then(
        () => "registered",
        () => "refused",
      ),
    ),
    "refused",
  );
  assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0);
});
