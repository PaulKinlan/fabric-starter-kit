// Writes kernel/source.ts: every file of this repository, as text. A deployed Worker can't read its repository, and a Fabric site
// has to publish the code that it runs. Wrangler runs this before each dev start and deploy, so it can't be forgotten.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { SECRET_PATH_RE } from "./shared.mjs";

const app = process.env.APP_FOLDER ?? "app"; // The tests use examples/garden.
const folders = ["app", "examples", "kernel", "scripts", "skills", "tests"];
const files = [".gitignore", ".dev.vars.example", "AGENTS.md", "README.md", "LICENSE", "package.json", "package-lock.json", "tsconfig.json", "wrangler.jsonc"];
for (const folder of folders)
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true }))
    if (entry.isFile()) files.push(`${entry.parentPath}/${entry.name}`.replaceAll("\\", "/"));
// All of this becomes public. So a name that keys have stops the build, and what an editor or a system hides in a folder stays out.
const secret = files.filter((path) => SECRET_PATH_RE.test(path));
if (secret.length) throw new Error(`${secret.join(", ")} looks like a secret, and everything in these folders is published. Move it out of them.`);
const hidden = (path) => path.includes("/") && path.split("/").some((part) => part.startsWith("."));
for (const path of files.filter(hidden)) console.warn(`${path} is hidden, so it isn't published`);

const source = {};
for (const path of files.filter((path) => path !== "kernel/source.ts" && !path.startsWith("kernel/source.ts.") && !hidden(path)).sort()) {
  if (path.startsWith("app/") && app !== "app") continue;
  const bytes = readFileSync(path), text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes)) throw new Error(`${path} isn't text. The starter only publishes text.`);
  source[path] = text;
  if (app !== "app" && path.startsWith(`${app}/`)) source[`app${path.slice(app.length)}`] = text;
}
if (process.env.FORK_URL) {
  const res = await fetch(process.env.FORK_URL, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`FORK_URL ${process.env.FORK_URL} returned ${res.status}`);
  const payload = await res.json();
  const forkApp = payload?.app;
  if (!forkApp || typeof forkApp !== "object" || Array.isArray(forkApp) || !Object.keys(forkApp).some((k) => k === "app/index.js")) {
    throw new Error("FORK_URL did not return a valid Fabric fork JSON with app/index.js");
  }
  for (const key of Object.keys(source)) if (key.startsWith("app/")) delete source[key];
  for (const [key, val] of Object.entries(forkApp)) {
    if (!key.startsWith("app/") || key.includes("..") || key.includes("\\") || typeof val !== "string") {
      throw new Error(`Invalid fork app entry: ${key}`);
    }
    source[key] = val;
  }
}
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const text = JSON.stringify(Object.fromEntries(Object.entries(source).sort(([a], [b]) => (a < b ? -1 : 1))), null, 1);
const made = `// Made by scripts/bundle-source.mjs. Don't edit.\n// Names everything below, so that a start with the same source has nothing to compare.\nexport const SOURCE_HASH = ${JSON.stringify(sha256(text))};\nexport const SOURCE: Record<string, string> = ${text};\n`;
let before = "";
try { before = readFileSync("kernel/source.ts", "utf8"); } catch {}
if (before !== made) { // Writing it anyway would restart `wrangler dev` forever.
  // In one step, because tests and other servers may be reading it.
  const next = `kernel/source.ts.${process.pid}`;
  writeFileSync(next, made);
  renameSync(next, "kernel/source.ts");
}
