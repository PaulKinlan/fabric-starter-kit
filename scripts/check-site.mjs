// How much of the Fabric protocol a site has. It only reads: node scripts/check-site.mjs https://example.com/
// Works on any site, whatever it is built with.
import { createHash } from "node:crypto";

const start = new URL(process.argv[2] ?? "http://localhost:8787/");
const ask = (address, headers = {}, method = "GET") => fetch(address, { method, headers, signal: AbortSignal.timeout(20_000) });
let failed = 0;
const line = (mark, what, why = "") => console.log(`${mark} ${what}${why ? `: ${why}` : ""}`);
const must = (good, what, why) => { if (!good) failed++; line(good ? "PASS" : "FAIL", what, good ? "" : why); return good; };
const should = (good, what, why) => { line(good ? "PASS" : "WARN", what, good ? "" : why); return good; };

const page = await ask(start), html = await page.text();
const header = /<([^>]+)>\s*;[^,]*\brel="?fabric\b/i.exec(page.headers.get("link") ?? "")?.[1];
const tag = html.match(/<link\b[^>]*>/gi)?.find((link) => /\brel\s*=\s*["']?fabric\b/i.test(link)), found = header ?? /\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(tag ?? "")?.[1];
must(found, "The page says where /_fabric is", 'add Link: </_fabric>; rel="fabric", or the same as a <link>');
const at = new URL(found ?? "/_fabric", start);

const words = await ask(at, { accept: "text/plain" }), text = await words.text();
must(words.ok && /text\/plain/.test(words.headers.get("content-type")), "/_fabric answers in plain words", `${words.status} ${words.headers.get("content-type")}`);
const machine = await ask(at, { accept: "application/json" }), about = await machine.json().catch(() => null);
if (!must(about && machine.ok, "/_fabric answers in JSON when asked", `${machine.status}`)) process.exit(1);
should(about.app && about.protocol, "The JSON has `app` and `protocol`", "add them");
should(about.protocol === "https://fabric.stevekrouse.com/protocol" || text.includes("fabric.stevekrouse.com/protocol"), "It links to the protocol", "link to https://fabric.stevekrouse.com/protocol");
should(/\baccept\b/i.test(machine.headers.get("vary") ?? ""), "Caches know that the answer depends on Accept", "add Vary: Accept");
should(machine.headers.get("access-control-allow-origin") === "*", "Pages on other sites can read it", "add Access-Control-Allow-Origin: *");
const llms = await ask(new URL("/llms.txt", at));
should(llms.ok && /_fabric/.test(await llms.text()), "/llms.txt points to /_fabric", "an agent that has never heard of Fabric starts there");

if (must(about.source, "It says where the source is", "`source` is missing")) {
  const files = await (await ask(new URL(about.source, at))).json(), paths = Object.keys(files);
  must(paths.length && Object.values(files).every((hash) => /^[0-9a-f]{64}$/.test(hash)), "The source is a map of paths to SHA-256", "each value is the SHA-256 of the file, in hex");
  should(!paths.some((path) => /(^|\/)(\.env|\.dev\.vars)$|\.pem$|(^|\/)id_rsa/.test(path)), "No file looks like a secret", paths.filter((path) => /\.env|\.dev\.vars|\.pem|id_rsa/.test(path)).join(", "));
  should(paths.some((path) => /^(readme|agents?|claude)\.md$/i.test(path)), "A README or agent file says how the code is arranged", "add one");
  const some = [paths[0], paths[Math.floor(paths.length / 2)], paths.at(-1), paths.find((path) => /\.html?$/.test(path))].filter(Boolean);
  for (const path of new Set(some)) {
    const file = await ask(`${new URL(about.source, at)}/${path.split("/").map(encodeURIComponent).join("/")}`), bytes = Buffer.from(await file.arrayBuffer());
    must(createHash("sha256").update(bytes).digest("hex") === files[path], `${path} matches its hash`, `${file.status}`);
    must(/^text\/plain/.test(file.headers.get("content-type")), `${path} is sent as text`, `it is ${file.headers.get("content-type")}, so its scripts could run on the site`);
  }
}
for (const [name, method] of [["data", "GET"], ["pullRequests", "GET"], ["fork", "GET"]]) if (should(about[name], `It has \`${name}\``, "optional")) {
  const answer = await ask(new URL(about[name], at), { accept: name === "fork" ? "*/*" : "application/json" }, method);
  must(answer.ok, `\`${name}\` answers`, answer.status);
}
should(about.inbox, "It has `inbox`", "optional, but security problems need a private address");
const wrong = await ask(`${at.href.replace(/\/$/, "")}/no-such-address`), error = await wrong.json().catch(() => ({}));
should(wrong.status === 404 && error.error, "An unknown address gives 404 and {\"error\"}", `${wrong.status}`);
console.log(failed ? `\n${failed} to fix.` : "\nIt follows the protocol. This didn't send anything, so try a pull request and a message by hand.");
process.exitCode = failed ? 1 : 0;
