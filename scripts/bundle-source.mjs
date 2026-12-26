// Writes kernel/source.ts: every file of this repository, as text. A deployed Worker can't read its repository, and a Fabric site
// has to publish the code that it runs. Wrangler runs this before each dev start and deploy, so it can't be forgotten.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";

const folders = ["app", "kernel", "scripts", "tests"];
const files = [".gitignore", ".dev.vars.example", "agent.md", "AGENTS.md", "README.md", "LICENSE", "package.json", "package-lock.json", "tsconfig.json", "wrangler.jsonc"];
for (const folder of folders)
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true }))
    if (entry.isFile()) files.push(`${entry.parentPath}/${entry.name}`);

const source = {};
for (const path of files.filter((path) => path !== "kernel/source.ts").sort()) {
  const bytes = readFileSync(path), text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes)) throw new Error(`${path} isn't text. The starter only publishes text.`);
  source[path] = text;
}
const made = `// Made by scripts/bundle-source.mjs. Don't edit.\nexport const SOURCE: Record<string, string> = ${JSON.stringify(source, null, 1)};\n`;
let before = "";
try { before = readFileSync("kernel/source.ts", "utf8"); } catch {}
if (before !== made) writeFileSync("kernel/source.ts", made); // Writing it anyway would restart `wrangler dev` forever.
