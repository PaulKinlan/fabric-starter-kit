import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const minimumNode = ">=22.19.0";
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("package metadata declares the Node version required by the locked toolchain", () => {
  const packageJson = JSON.parse(read("package.json"));
  const packageLock = JSON.parse(read("package-lock.json"));

  assert.equal(packageJson.engines?.node, minimumNode);
  assert.equal(packageLock.packages[""].engines?.node, minimumNode);
});

test("contributor setup selects and documents a supported Node version", () => {
  assert.equal(read(".nvmrc").trim(), "22.19.0");
  assert.match(read("README.md"), /Node 22\.19\.0 or later/);
});
