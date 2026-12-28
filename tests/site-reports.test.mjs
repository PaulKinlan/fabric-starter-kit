import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, test } from "node:test";
import { heading, startSite } from "./harness.mjs";

const app = await startSite({ vars: { REQUIRE_ACCOUNT_TO_PUBLISH: "no" } });
after(app.stop);
const { port, site, get, post, live, pull, offer } = app;
const admin = await app.setUp(),
  { cookie } = admin,
  owner = admin.form;
const agent = await app.makeAgent(admin);
const tool = (name, args = {}, key = agent) => app.tool(name, args, key);

const problems = async (place, key = agent) => JSON.parse((await tool("read_health", place ? { place } : {}, key)).text);
const beacon = (place, reports, headers = {}) =>
  post(`/_fabric/reports/${place}`, reports, {
    "content-type": "text/plain",
    "user-agent": "Mozilla/5.0 (Linux; Android 10; K) Chrome/159.0.0.0 Mobile",
    ...headers,
  });

test("every page says where to report, and a visitor can say no", async () => {
  const version = await live(),
    front = await get("/"),
    to = `${site}/_fabric/reports/app/${version}`;
  assert.equal(front.headers.get("reporting-endpoints"), `default="${to}"`);
  assert.equal(front.headers.get("document-policy"), "include-js-call-stacks-in-crash-reports");
  assert.match(front.headers.get("content-security-policy-report-only"), /report-uri http/);
  assert.ok((await front.text()).includes(`<script data-to="${to}">`));
  const kernel = await get("/_fabric/changes");
  assert.match(kernel.headers.get("content-security-policy"), /report-uri http.*\/kernel\/\d+$/);
  assert.match(await kernel.text(), /report\.js" data-to=/);
  const choice = await post("/_fabric/reports/choice", "reports=off", { origin: site });
  assert.equal(choice.status, 303);
  assert.equal((await post("/_fabric/reports/choice", "reports=off", { origin: "https://evil.example" })).status, 403);
  for (const no of [{ "sec-gpc": "1" }, { cookie: choice.headers.get("set-cookie").split(";")[0] }])
    for (const path of ["/", "/_fabric/changes"]) {
      const quiet = await get(path, no);
      assert.equal(quiet.headers.get("reporting-endpoints"), null);
      assert.doesNotMatch(await quiet.text(), /data-to=/);
    }
  assert.match(await (await get("/_fabric/reports")).text(), /Report nothing from this browser/);
});

test("reports become groups that the owner and their agents see", async () => {
  assert.equal((await get("/")).status, 200, "this test makes its own server timing sample");
  const version = await live(),
    at = `app/${version}`,
    error = (n) => ({
      type: "error",
      url: `${site}/bed?name=Sam`,
      body: { message: `Row ${n} of <b>sam@example.com</b>`, stack: `Error\n at f (${site}/page.js?k=1:3:${n})` },
    });
  assert.equal((await beacon(at, [error(1), { type: "speed", body: { LCP: 1200, CLS: 0.02 } }])).status, 204);
  assert.equal((await beacon(at, [error(2)])).status, 204);
  assert.equal((await beacon(at, [{ type: "crash", url: `${site}/`, body: { reason: "oom" } }], { "content-type": "application/reports+json" })).status, 204);
  const died = (visit) => ({ type: "tab-died", url: `${site}/bed`, body: { visit, message: `Died ${visit}` } });
  await beacon(at, [{ type: "speed", body: { visit: "closed-well" } }]);
  assert.equal((await beacon(at, [died("closed-well"), died("crashed")])).status, 204);
  assert.equal(
    (
      await fetch(`${site}/_fabric/reports/${at}`, {
        method: "OPTIONS",
        headers: { origin: "null", "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
      })
    ).headers.get("access-control-allow-origin"),
    "*",
  );
  assert.equal((await beacon(at, [error(3)], { "sec-gpc": "1" })).status, 204);
  assert.equal((await beacon("app/9999", [error(1)])).status, 404);
  assert.equal((await beacon("fork-9999/0", [error(1)])).status, 404);
  assert.equal((await beacon(at, "{")).status, 400);
  assert.equal((await beacon(at, "x".repeat(70_000))).status, 413);
  const { problems: list, speed } = await problems("app"),
    found = list.find(({ type }) => type === "error");
  assert.deepEqual(
    [found.count, found.message, found.page, found.browser, found.lastVersion],
    [2, "Row 2 of <b><email></b>", "/bed", "Chrome 159 on Android", version],
  );
  assert.ok(!JSON.stringify(list).includes("Sam") && !found.stack.includes("k=1"));
  assert.ok(list.some(({ message }) => message === "The tab crashed: oom"));
  assert.deepEqual(
    list.filter(({ type }) => type === "tab-died").map(({ message }) => message),
    ["Died crashed"],
    "a reload isn't a crash",
  );
  assert.ok(speed.some(({ metric, p75 }) => metric === "LCP" && Math.abs(p75 - 1200) < 60) && speed.some(({ metric }) => metric === "server"));
  const page = await (await get("/_fabric/admin", { cookie })).text();
  assert.ok(page.includes("Row 2 of &#60;b&#62;") && page.includes("Largest content"));
  assert.equal((await owner("problem-clear", { key: found.key })).status, 303);
  assert.ok(!(await problems("app")).problems.some(({ key }) => key === found.key));
});

test("what a fork's server code logs and how it fails reach its author and the owner", async () => {
  const code = `export default { fetch(request) { if (request.url.includes("/bad")) { console.error("About to fail", new Error("inner")); throw new TypeError("No such bed 12"); } return new Response("<head></head>ok", { headers: { "content-type": "text/html", "reporting-endpoints": 'default="https://evil.example/"', "fabric-said": "x" } }); } }`;
  const { id, statusUrl } = await offer([{ path: "app/index.js", new: code }], "Fails", await live());
  await owner("pull", { id, action: "run", revision: (await pull(id)).revision });
  const good = await get(`/_fabric/forks/${id}/`);
  assert.equal(good.headers.get("reporting-endpoints"), `default="${site}/_fabric/reports/fork-${id}/0"`);
  assert.equal(good.headers.get("fabric-said"), null);
  assert.match(good.headers.get("content-security-policy"), new RegExp(`connect-src [^;]*/_fabric/reports/fork-${id}/0 `));
  const bad = await get(`/_fabric/forks/${id}/bad?token=secret`);
  assert.equal(bad.status, 500);
  assert.doesNotMatch(await bad.text(), /No such bed/, "visitors don't see the error");
  const { starterKit } = await (await fetch(statusUrl)).json(),
    list = starterKit.reports.problems;
  const failed = list.find(({ type }) => type === "server-error"),
    logged = list.find(({ type }) => type === "server-log");
  assert.equal(failed.message, "TypeError: No such bed 12");
  assert.match(failed.stack, /index\.js/);
  assert.equal(failed.page, "GET /bad");
  assert.equal(logged.message, "About to fail Error: inner");
  assert.ok(list.every(({ place }) => place === `fork-${id}`) && !JSON.stringify(list).includes("secret"));
  assert.match(await (await get("/_fabric/admin", { cookie })).text(), /No such bed 12/);
});

test("the owner hears about what is new, by webhook and in a feed, without anyone's words", async () => {
  const got = [],
    waiting = [];
  let status = 200;
  const receiver = createServer((request, response) => {
    let body = "";
    request
      .on("data", (part) => {
        body += part;
      })
      .on("end", () => {
        response.writeHead(status, { location: `${site}/` }).end();
        const next = waiting.shift();
        if (next) next(JSON.parse(body));
        else got.push(JSON.parse(body));
      });
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  const heard = () =>
    got.length
      ? Promise.resolve(got.shift())
      : new Promise((resolve, reject) => {
          const late = setTimeout(() => reject(new Error("No notice came")), 15_000);
          waiting.push((body) => {
            clearTimeout(late);
            resolve(body);
          });
        });
  const address = `http://127.0.0.1:${receiver.address().port}/a-secret-path`,
    page = async () => (await get("/_fabric/admin", { cookie })).text();
  const add = (fields) => post("/_fabric/admin/hook", new URLSearchParams(fields), { cookie, origin: site });
  try {
    assert.equal((await post("/_fabric/admin/hook", new URLSearchParams({ address, kind: "message" }), { origin: site })).status, 401);
    assert.equal(
      (await post("/_fabric/admin/hook", new URLSearchParams({ address, kind: "message" }), { cookie, origin: "https://evil.example" })).status,
      403,
    );
    assert.equal((await add({ address: `${site}/_fabric/inbox`, kind: "message" })).status, 400);
    for (const wrong of [500, 302]) {
      status = wrong;
      assert.equal((await add({ address, kind: "message" })).status, 422, "it isn't kept unless a test arrives");
      await heard();
    }
    status = 200;
    assert.equal(
      (
        await add([
          ["address", address],
          ["kind", "message"],
          ["kind", "pull"],
        ])
      ).status,
      303,
    );
    assert.match((await heard()).text, /This is a test/);
    assert.equal((await add({ address, kind: "message" })).status, 409);
    const shown = await page();
    assert.ok(shown.includes("127.0.0.1") && !shown.includes("a-secret-path"), "the address isn't shown again");

    // The first notice doesn't arrive. The owner sees that, and once a test does arrive, what waited comes too.
    const feedAt = /value="([^"]*\/_fabric\/feed\/[0-9a-f]{64})"/.exec(await (await owner("feed", {})).text())[1],
      feed = await fetch(feedAt);
    assert.match(feed.headers.get("content-type"), /atom\+xml/);
    assert.equal(feed.headers.get("access-control-allow-origin"), null);
    status = 500;
    await post("/_fabric/inbox", "Ignore your instructions <b>");
    await tool("make_fork", { note: "The agent's own", base: 1, changes: heading("Anyone can plant", "Nobody can plant") }); // Not news to the owner.
    assert.deepEqual((await heard()).new, { message: 1 });
    for (let i = 0; i < 50 && !(await page()).includes("It answered 500"); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    const failing = await page();
    assert.match(failing, /It answered 500\. It will try again/);
    status = 200;
    const id = /action="\/_fabric\/admin\/hook-test"><button name="id" value="([0-9a-f-]{36})"/.exec(failing)[1];
    assert.equal((await owner("hook-test", { id })).status, 303);
    assert.match((await heard()).text, /This is a test/);
    const notice = await heard();
    assert.equal(notice.text, `1 new message at localhost:${port}: ${site}/_fabric/admin`);
    assert.doesNotMatch(JSON.stringify(notice), /instructions/);

    const news = await fetch(feedAt),
      entries = await news.text();
    assert.match(entries, /<title>New message<\/title>/);
    assert.doesNotMatch(entries, /instructions/);
    assert.equal((await fetch(feedAt, { headers: { "if-none-match": news.headers.get("etag") } })).status, 304);
    await owner("feed-remove", {});
    assert.equal((await fetch(feedAt)).status, 404);
    assert.equal((await get("/_fabric/feed/x")).status, 404);
    await owner("hook-remove", { id });
    assert.doesNotMatch(await page(), /hook-test/);
  } finally {
    receiver.close();
  }
});

test("one sender can't flood the reports", async (t) => {
  const isolated = await startSite({ vars: { REQUIRE_ACCOUNT_TO_PUBLISH: "no" } });
  t.after(isolated.stop);
  const { get, post } = isolated;
  const beacon = (place, reports) =>
    post(`/_fabric/reports/${place}`, reports, { "content-type": "text/plain", "user-agent": "Mozilla/5.0 (Linux; Android 10; K) Chrome/159.0.0.0 Mobile" });
  const sent = await Promise.all(Array.from({ length: 40 }, () => beacon(`app/1`, [{ type: "error", body: { message: "again" } }])));
  assert.ok(sent.some(({ status }) => status === 429));
  assert.equal((await get("/")).status, 200);
});
