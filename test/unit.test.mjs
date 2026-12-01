// Docs: ../README.md#tests
// Unit tests for the pure rules and the configuration runInSandbox assembles. The loader is
// faked, so nothing here needs a Worker runtime; test/e2e.mjs proves the real one.

import test from "node:test";
import assert from "node:assert/strict";

import {
  buildWrapperModule,
  clampInt,
  egressBlockReason,
  hostAllowed,
  isBlockedHost,
  normalizeHost,
  parseAllowHosts,
  runInSandbox,
} from "../src/index.js";

test("normalizeHost accepts hosts and wildcards, rejects schemes and ports", () => {
  assert.equal(normalizeHost(" API.Example.com "), "api.example.com");
  assert.equal(normalizeHost("*.example.com"), "*.example.com");
  assert.equal(normalizeHost("https://example.com"), null);
  assert.equal(normalizeHost("example.com:443"), null);
  assert.equal(normalizeHost("localhost"), null);
  assert.equal(normalizeHost(""), null);
});

test("isBlockedHost refuses loopback, private literals and metadata", () => {
  for (const host of ["localhost", "api.localhost", "box.local", "svc.internal", "127.0.0.1", "169.254.169.254", "metadata.google.internal", "[::1]"]) {
    assert.equal(isBlockedHost(host), true, host);
  }
  assert.equal(isBlockedHost("example.com"), false);
});

test("hostAllowed matches exact and one-or-more-label wildcards", () => {
  assert.equal(hostAllowed("api.example.com", ["api.example.com"]), true);
  assert.equal(hostAllowed("a.b.example.com", ["*.example.com"]), true);
  assert.equal(hostAllowed("example.com", ["*.example.com"]), false);
  assert.equal(hostAllowed("evilexample.com", ["*.example.com"]), false);
  assert.equal(hostAllowed("api.example.com", []), false);
});

test("parseAllowHosts dedupes, drops invalid entries and caps the list", () => {
  assert.deepEqual(parseAllowHosts("a.com, b.com, a.com, nope"), ["a.com", "b.com"]);
  assert.deepEqual(parseAllowHosts(["*.x.dev", "*.x.dev"]), ["*.x.dev"]);
  assert.deepEqual(parseAllowHosts(null), []);
  assert.equal(parseAllowHosts(Array.from({ length: 30 }, (_, i) => `h${i}.com`), 5).length, 5);
});

test("clampInt bounds and falls back", () => {
  assert.equal(clampInt(500, 10, 250, 50), 250);
  assert.equal(clampInt(1, 10, 250, 50), 10);
  assert.equal(clampInt("abc", 10, 250, 50), 50);
});

test("egressBlockReason applies protocol, routability and allowlist in order", () => {
  assert.equal(egressBlockReason("http://example.com", ["example.com"]), "https only");
  assert.equal(egressBlockReason("https://127.0.0.1/x", ["example.com"]), "host is not routable");
  assert.equal(egressBlockReason("https://example.com", []), "no allowlist configured");
  assert.equal(egressBlockReason("https://other.com", ["example.com"]), "other.com is not in the allowlist");
  assert.equal(egressBlockReason("https://api.example.com", ["*.example.com"]), null);
});

test("buildWrapperModule imports the named handler and embeds the log caps", () => {
  const source = buildWrapperModule({ handler: "onRun", maxLogs: 3, maxLogLine: 99 });
  assert.match(source, /import \{ onRun \} from "\.\/user\.js"/);
  assert.match(source, /logs\.length < 3/);
  assert.match(source, /slice\(0, 99\)/);
  assert.match(source, /extends WorkerEntrypoint/);
});

function fakeLoader(configs, run) {
  return {
    get(id, getCode) {
      const config = getCode();
      configs.push({ id, config });
      return {
        getEntrypoint() {
          return { run: run ?? (async () => ({ ok: true, logs: [], result: null })) };
        },
      };
    },
  };
}

test("runInSandbox refuses a missing loader, empty code, and oversized code", async () => {
  assert.equal((await runInSandbox(null, null, { id: "x", code: "y" })).status, "error");
  assert.match((await runInSandbox(fakeLoader([]), null, { id: "x", code: "  " })).error, /No code/);
  const big = "a".repeat(64 * 1024 + 1);
  assert.match((await runInSandbox(fakeLoader([]), null, { id: "x", code: big })).error, /exceeds/);
});

test("runInSandbox passes scoped env, clamped limits and no gateway when ctx.exports is absent", async () => {
  const configs = [];
  const loader = fakeLoader(configs);
  const outcome = await runInSandbox(loader, undefined, {
    id: "fn:1:abc",
    code: "export async function onEmail() {}",
    env: { SECRET: "s3cret" },
    allowHosts: "api.example.com",
    limits: { cpuMs: 9_999, subRequests: 0 },
    timeoutMs: 100,
  });
  assert.equal(outcome.status, "ok");
  const { id, config } = configs[0];
  assert.equal(id, "fn:1:abc");
  assert.deepEqual(config.env, { SECRET: "s3cret" });
  assert.deepEqual(config.limits, { cpuMs: 250, subRequests: 1 });
  assert.equal(config.globalOutbound, null, "no gateway must mean no network");
});

test("runInSandbox picks the named gateway entrypoint and forwards the allowlist", async () => {
  const configs = [];
  const calls = [];
  const ctx = {
    exports: {
      Egress: (opts) => {
        calls.push(opts);
        return { stub: true };
      },
    },
  };
  await runInSandbox(fakeLoader(configs), ctx, {
    id: "x",
    code: "export async function onEmail() {}",
    allowHosts: ["a.com", "b.com"],
    gatewayExport: "Egress",
  });
  assert.deepEqual(calls[0].props.hosts, ["a.com", "b.com"]);
  assert.deepEqual(configs[0].config.globalOutbound, { stub: true });
});

test("runInSandbox maps a thrown handler and a hung handler to error and timeout", async () => {
  const failed = fakeLoader([], async () => ({ ok: false, logs: ["log: x"], error: "boom" }));
  const error = await runInSandbox(failed, null, { id: "x", code: "export async function onEmail() {}" });
  assert.equal(error.status, "error");
  assert.equal(error.error, "boom");
  assert.deepEqual(error.logs, ["log: x"]);

  const hung = fakeLoader([], () => new Promise(() => {}));
  const timeout = await runInSandbox(hung, null, {
    id: "x",
    code: "export async function onEmail() {}",
    timeoutMs: 100,
  });
  assert.equal(timeout.status, "timeout");
});

test("runInSandbox returns the handler result for artifact-style callers", async () => {
  const loader = fakeLoader(
    [],
    async () => ({ ok: true, logs: [], result: { text: "done", artifacts: [{ name: "a.txt", contentBase64: "eA==" }] } }),
  );
  const outcome = await runInSandbox(loader, null, { id: "x", code: "export async function onEmail() {}" });
  assert.equal(outcome.result.text, "done");
  assert.equal(outcome.result.artifacts[0].name, "a.txt");
});
