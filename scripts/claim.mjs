// Makes a one-time setup code, stores it as the site's secret and prints a link that makes whoever opens it the owner:
// npm run claim -- https://my-site.example/ [--name my-worker]
// It also lets an owner who lost their passkey make another one.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { isMain, needWrangler } from "./shared.mjs";

// The Worker that gets the code. An address at workers.dev starts with its name, whatever wrangler.jsonc says. Null means the one in wrangler.jsonc.
export const workerAt = (site, name) => name ?? (site.hostname.endsWith(".workers.dev") ? site.hostname.split(".").at(-4) ?? null : null);

if (isMain(import.meta.url)) {
  const stop = (words) => { console.error(words); process.exit(1); };
  let given;
  try { given = parseArgs({ allowPositionals: true, options: { name: { type: "string" } } }); } catch (error) { stop(error.message); }
  const site = URL.parse(given.positionals[0] ?? "");
  if (!site || !/^https?:$/.test(site.protocol)) stop("Say which site: npm run claim -- https://my-site.example/ [--name my-worker]");
  const name = workerAt(site, given.values.name), code = randomBytes(24).toString("base64url");
  try {
    console.log(`Giving the code to ${name ? `the Worker ${name}` : "the Worker that wrangler.jsonc names. If the site is another one, add --name"}.`);
    execFileSync(process.execPath, [needWrangler(), "secret", "put", "SETUP_CODE", ...(name ? ["--name", name] : [])], { input: code, stdio: ["pipe", "inherit", "inherit"] });
  } catch (error) { stop(`The site didn't get the code, so there is no link. ${error.status ? "Wrangler says why above." : error.message}`); }
  // Browsers don't send what is after the #, so the code stays out of the logs.
  console.log(`\nOpen this to become the owner. It works once, so send it to nobody else:\n\n${new URL("/_fabric/admin", site)}#code=${code}\n`);
}
