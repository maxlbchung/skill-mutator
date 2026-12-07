// Audit regressions for the dashboard server's request hygiene + the SPA's HTML escaping. Pure: no
// server is started, no DB, no network.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { isInside, isSafeSegment, isLoopbackAddress, requestRejection, unsafeLaunchField } from "../scripts/server.js";
import { esc } from "../scripts/webpages/lib/util.js";

test("isInside rejects prefix-sharing siblings and traversal, accepts real children", () => {
  const root = path.resolve("/data/genomes/abc");
  assert.equal(isInside(root, path.join(root, "SKILL.md")), true);
  assert.equal(isInside(root, path.join(root, "sub", "x.md")), true);
  assert.equal(isInside(root, path.join(root, "..foo")), true); // a file literally named "..foo" is inside
  assert.equal(isInside(root, root), true);
  assert.equal(isInside(root, path.resolve("/data/genomes/abcd/SKILL.md")), false); // old startsWith() let this through
  assert.equal(isInside(root, path.join(root, "..", "..", "mutator.db")), false);
});

test("isSafeSegment: genome-hash URL segments cannot carry separators or dot-traversal", () => {
  assert.equal(isSafeSegment("a3f9c0de" + "0".repeat(56)), true);
  for (const bad of ["..", ".", "../x", "..\\..\\Windows", "a/b", "a\\b", "", null, undefined, 42]) {
    assert.equal(isSafeSegment(bad), false, String(bad));
  }
});

test("requestRejection: localhost-only, Host must be loopback (DNS rebinding), cross-site POSTs refused", () => {
  const ok = { method: "GET", remoteAddress: "127.0.0.1", host: "localhost:5210" };
  assert.equal(requestRejection(ok), null);
  assert.equal(requestRejection({ ...ok, remoteAddress: "::1", host: "[::1]:5210" }), null);
  assert.equal(requestRejection({ ...ok, remoteAddress: "::ffff:127.0.0.1", host: "127.0.0.1:5210" }), null);
  // CLI clients (curl / node http) send no Origin on POST — still allowed.
  assert.equal(requestRejection({ ...ok, method: "POST" }), null);
  // The SPA itself: same-origin POST.
  assert.equal(requestRejection({ ...ok, method: "POST", origin: "http://localhost:5210" }), null);

  assert.match(requestRejection({ ...ok, remoteAddress: "192.168.1.20" }), /localhost/);
  assert.match(requestRejection({ ...ok, host: "evil.example:5210" }), /Host/);
  assert.match(requestRejection({ ...ok, method: "POST", origin: "https://evil.example" }), /cross-origin/);
  assert.match(requestRejection({ ...ok, method: "POST", origin: "null" }), /cross-origin/);
  assert.equal(isLoopbackAddress("10.0.0.1"), false);
});

test("unsafeLaunchField: argv values that run.mjs would read as flags (or non-strings) are refused", () => {
  assert.equal(unsafeLaunchField({ suite: "clean-train", val: "clean-val", models: ["claude-x"], mutatorModel: "m", skillDir: "C:\\skills\\a" }), null);
  assert.equal(unsafeLaunchField({ mutatorModel: "--real" }), "mutatorModel"); // would flip a dry launch to real spend
  assert.equal(unsafeLaunchField({ models: ["--real"] }), "models");
  assert.equal(unsafeLaunchField({ models: "a,b" }), "models");
  assert.equal(unsafeLaunchField({ suite: 1, val: 2 }), null); // numbers are stringified, not flags
  assert.equal(unsafeLaunchField({ suite: { x: 1 } }), "suite"); // used to crash the server (unhandled rejection)
  assert.equal(unsafeLaunchField({ nonce: " -x" }), "nonce");
});

test("esc escapes quotes too, so it is safe inside quoted attributes", () => {
  assert.equal(esc(`a"b'c<d>&`), "a&quot;b&#39;c&lt;d&gt;&amp;");
  assert.equal(esc(null), "");
  assert.equal(esc(0), "0");
});
