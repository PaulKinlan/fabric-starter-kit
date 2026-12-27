import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { passkeysFor, relatedOrigins } from "../kernel/accounts.ts";

test("passkeysFor and relatedOrigins handle unset PASSKEY_HOME", () => {
  const env = {};
  assert.equal(relatedOrigins(env), null);
  assert.deepEqual(passkeysFor(new URL("https://example.workers.dev/_fabric/account"), env), {
    rpID: "example.workers.dev",
    legacyRpID: null,
    origin: "https://example.workers.dev",
  });
});

test("passkeysFor and relatedOrigins return native rpID plus legacyRpID and exclude PASSKEY_HOME", () => {
  const env = {
    PASSKEY_HOME: "https://Example.workers.dev/",
    ADDRESSES: "https://fabric.builders/, www.fabric.builders, fabric.builders, example.workers.dev",
  };
  assert.deepEqual(relatedOrigins(env), {
    origins: ["https://fabric.builders", "https://www.fabric.builders"],
  });
  assert.deepEqual(passkeysFor(new URL("https://fabric.builders/_fabric/account"), env), {
    rpID: "fabric.builders",
    legacyRpID: "example.workers.dev",
    origin: "https://fabric.builders",
  });
  assert.deepEqual(passkeysFor(new URL("https://example.workers.dev/_fabric/account"), env), {
    rpID: "example.workers.dev",
    legacyRpID: null,
    origin: "https://example.workers.dev",
  });
  assert.throws(
    () => passkeysFor(new URL("https://other.example/_fabric/account"), env),
    (err) => err.status === 403 && /ADDRESSES/.test(err.message),
  );
});

test("wrangler.jsonc enables keep_vars so dashboard overrides persist across deploys", () => {
  const cfg = readFileSync("wrangler.jsonc", "utf8");
  assert.match(cfg, /"keep_vars"\s*:\s*true/);
  assert.doesNotMatch(cfg, /fabric\.builders/);
});
