// ESLint over the JavaScript of the repository. The kernel's TypeScript already has tsc (npm run typecheck), which is stricter
// than any lint rule, so the files here are the ones tsc never sees: the browser scripts, the tooling, the tests, and the app.
// Where the code runs decides which names exist, so each block carries the globals of its own place.
import js from "@eslint/js";
import globals from "globals";

export default [
  {
    // Made by scripts, never in a checkout. Everything that isn't code is outside the patterns below anyway.
    ignores: ["node_modules/", "fleet-reports/", "kernel/source.ts", "worker-configuration.d.ts"],
  },
  js.configs.recommended,
  {
    // The issue asked for accidental var to be caught, and the recommended preset doesn't: everything here is let and const.
    rules: { "no-var": "error" },
  },
  {
    // The kernel's own pages (kernel/pages.ts loads these with a <script>).
    files: ["kernel/browser/**/*.js"],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    // Node: the validators and builders, the tests, and this file.
    files: ["scripts/**/*.mjs", "tests/**/*.mjs", ".github/tests/**/*.mjs", "eslint.config.js"],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    // Node too, but what they hand to page.evaluate() runs in the page.
    files: ["tests/browser/**/*.mjs"],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    // The app and the example app. They run in the worker, in a browser fork and in a hosted fork, and their pages are
    // sandboxed (AGENTS.md, "Rules for app/"): no cookies, nothing of the browser's own storage, no service worker.
    // scripts/validate-app.mjs refuses them in what gets published; these rules refuse them while the code is written.
    files: ["app/**/*.js", "examples/**/*.js"],
    languageOptions: { globals: { ...globals.browser } },
    rules: {
      "no-restricted-globals": [
        "error",
        { name: "localStorage", message: "App pages are sandboxed: there is no localStorage. Keep state in store." },
        { name: "sessionStorage", message: "App pages are sandboxed: there is no sessionStorage. Keep state in store." },
        { name: "indexedDB", message: "App pages are sandboxed: there is no indexedDB. Keep state in store." },
      ],
      "no-restricted-properties": [
        "error",
        { object: "document", property: "cookie", message: "App pages are sandboxed: there are no cookies. Keep state in store." },
        { object: "navigator", property: "serviceWorker", message: "App pages are sandboxed: there are no service workers." },
      ],
    },
  },
];
