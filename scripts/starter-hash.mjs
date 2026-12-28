// Writes kernel/starter.ts, which names the blank first page exactly. Only for this repository, after a change to that page:
// npm run starter
// An app of your own in app/ needs no new name: the site then sees that it isn't the blank page, which is right.
// @ts-check
import { writeFileSync } from "node:fs";
import { appHash } from "./shared.mjs";

writeFileSync(
  "kernel/starter.ts",
  `// Made by \`npm run starter\`. The blank first page, by the SHA-256 of its files. That page alone may make a code that pairs an agent: see
// isStockStarterApp in store.ts. It is written down here, so that an app that takes the page's place in app/ doesn't get that right too.
export const STARTER_APP_HASH = ${JSON.stringify(appHash())};
`,
);
