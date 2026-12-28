// What the scripts here have in common.
// @ts-check
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Names that keys and settings have. A site publishes its files, so none of these may be among them.
export const SECRET_PATH_RE =
  /(^|\/)(\.env(\.(?!example$|sample$|template$).*)?|\.dev\.vars(\.(?!example$|sample$|template$).*)?|\.npmrc|id_rsa(\..*)?)$|\.(pem|key)$/i;

/** @param {string} path */
const real = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};
// Whether a script was started by itself, and not imported. The path of a file: URL isn't a path on Windows, or where a folder has a space.
/** Whether a script was started by itself, and not imported. The path of a file: URL isn't a path on Windows, or where a folder has a space.
 * @param {string} url @param {string | undefined} started
 */
export const isMain = (url, started = process.argv[1]) => typeof started === "string" && real(started) === real(fileURLToPath(url));

// Wrangler as package-lock.json has it. `npx wrangler` would fetch any other version when it isn't installed.
export const WRANGLER = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
export const needWrangler = () => {
  if (!existsSync(WRANGLER)) throw new Error("Wrangler isn't installed here. Run npm install first");
  return WRANGLER;
};

// Names the code in a folder, the same way as revisionOf in kernel/core.ts.
export const appHash = (folder = "app") => {
  /** @param {string} text */
  const sha256 = (text) => createHash("sha256").update(text).digest("hex");
  const paths = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `${entry.parentPath}/${entry.name}`.replaceAll("\\", "/"))
    .sort();
  return sha256(JSON.stringify(paths.map((path) => [`app${path.slice(folder.length)}`, sha256(readFileSync(path, "utf8"))])));
};
