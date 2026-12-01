// Docs: README.md
//
// Run untrusted agent code in a Cloudflare Dynamic Worker.
//
// The module is loaded with `env.LOADER.get(id, ...)`, never `eval` (the Workers runtime forbids
// code generation from strings). Three properties matter and each is enforced here, not by the
// caller:
//   - `env` is only what you pass in — no platform bindings leak in;
//   - `globalOutbound` is a loopback gateway that enforces https, a host allowlist, and no
//     redirect hopping. When no gateway is available the sandbox gets `null`, i.e. no network;
//   - `limits.cpuMs` / `limits.subRequests` bound the invocation, and a parent-side wall-clock
//     race bounds a hung await.
//
// This module has no `cloudflare:workers` import so it can be unit-tested under Node. The
// WorkerEntrypoint export lives in ./egress.js.

export const DEFAULTS = {
  timeoutMs: 5_000,
  cpuMs: 50,
  subRequests: 5,
  maxLogs: 20,
  maxLogLine: 2_000,
  maxHosts: 20,
  // The oldest date that is still current enough to be safe; bump deliberately.
  compatibilityDate: "2026-11-01",
};

export const LIMITS = {
  cpuMs: { min: 10, max: 250 },
  subRequests: { min: 1, max: 10 },
  timeoutMs: { min: 100, max: 30_000 },
  codeBytes: 64 * 1024,
};

// ---- pure helpers ----------------------------------------------------------

/** A host allow entry: `api.example.com` or `*.example.com`. No scheme, path, port. */
export function normalizeHost(value) {
  const v = String(value ?? "").trim().toLowerCase();
  if (!v || v.length > 253) return null;
  if (!/^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(v)) return null;
  return v;
}

/** Hostnames the gateway must never forward to, regardless of allowlist. */
export function isBlockedHost(hostname) {
  const h = String(hostname ?? "").toLowerCase().replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return true;           // IPv4 literal
  if (h.includes(":")) return true;                               // IPv6 literal
  if (h === "metadata.google.internal" || h === "169.254.169.254") return true;
  return false;
}

/** Does an allowlist entry cover this host? Exact match, or `*.` one label deep or more. */
export function hostAllowed(hostname, allow) {
  const h = String(hostname ?? "").toLowerCase().replace(/\.$/, "");
  return (allow ?? []).some((entry) => {
    const e = String(entry).toLowerCase();
    if (e.startsWith("*.")) return h.endsWith(e.slice(1)) && h.length > e.length - 1;
    return h === e;
  });
}

/** Normalise a host list from JSON, CSV, or an array; returns [] when nothing valid remains. */
export function parseAllowHosts(raw, max = DEFAULTS.maxHosts) {
  if (raw == null) return [];
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : null;
  if (!list) return [];
  const out = [];
  for (const item of list) {
    const host = normalizeHost(item);
    if (!host) continue;
    if (!out.includes(host)) out.push(host);
    if (out.length >= max) break;
  }
  return out;
}

/** Clamp a number into [min, max], falling back when it is not finite. */
export function clampInt(value, min, max, fallback) {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/**
 * Why a request may not leave the sandbox, or null when it may.
 * Rules, in order: https only; routable host; non-empty allowlist; host on it.
 */
export function egressBlockReason(url, hosts) {
  let parsed;
  try {
    parsed = url instanceof URL ? url : new URL(String(url));
  } catch {
    return "invalid url";
  }
  if (parsed.protocol !== "https:") return "https only";
  if (isBlockedHost(parsed.hostname)) return "host is not routable";
  const allow = hosts ?? [];
  if (!allow.length) return "no allowlist configured";
  if (!hostAllowed(parsed.hostname, allow)) return `${parsed.hostname} is not in the allowlist`;
  return null;
}

/**
 * The gateway's whole behaviour, as a function, so both the exported entrypoint and a caller
 * with its own class share one implementation. Redirects are returned to the sandbox instead of
 * followed: a 302 cannot walk around the allowlist.
 */
export async function egressFetch(request, hosts, options = {}) {
  const reason = egressBlockReason(request.url, hosts);
  if (reason) return new Response(`blocked: ${reason}`, { status: 403 });
  const headers = new Headers(request.headers);
  if (!headers.has("user-agent")) headers.set("user-agent", options.userAgent ?? "agent-worker-sandbox/0.1");
  return fetch(new Request(request, { headers, redirect: "manual" }));
}

/**
 * Export this class from a Worker and give it to the loader as `globalOutbound`.
 * It lives in ./egress.js so this module stays importable outside a Worker runtime.
 */

// ---- code generation -------------------------------------------------------

/**
 * The module the loader actually runs. The caller's code is `user.js` and must export
 * `handler`; this wrapper adds a WorkerEntrypoint class (so the parent can call it over RPC),
 * captures console output, resolves capability bindings, and turns a throw into a result.
 */
export function buildWrapperModule(options = {}) {
  const handler = options.handler ?? "onEmail";
  const maxLogs = options.maxLogs ?? DEFAULTS.maxLogs;
  const maxLogLine = options.maxLogLine ?? DEFAULTS.maxLogLine;
  return `import { WorkerEntrypoint } from "cloudflare:workers";
import { ${handler} } from "./user.js";

const line = (args) => args.map((a) => {
  if (typeof a === "string") return a;
  try { return JSON.stringify(a); } catch { return String(a); }
}).join(" ").slice(0, ${maxLogLine});

const valuesOf = (secrets) => Object.values(secrets || {}).filter((v) => typeof v === "string" && v.length >= 6);

export default class extends WorkerEntrypoint {
  async run(payload) {
    const logs = [];
    const capture = (level) => (...args) => {
      if (logs.length < ${maxLogs}) logs.push(level + ": " + line(args));
    };
    const original = { log: console.log, warn: console.warn, error: console.error, info: console.info };
    console.log = capture("log");
    console.warn = capture("warn");
    console.error = capture("error");
    console.info = capture("log");
    const resolve = async () => {
      const env = this.env || {};
      // A capability binding (SecretVault.all) is resolved per run; values never sit in the
      // loader's env snapshot when the caller passes a capability instead of a plain object.
      const secrets = env.SECRETS && typeof env.SECRETS.all === "function"
        ? await env.SECRETS.all()
        : (env.SECRETS || {});
      const sandbox = Object.assign({}, env);
      delete sandbox.SECRETS;
      return Object.assign(sandbox, secrets);
    };
    try {
      const env = await resolve();
      const values = valuesOf(env);
      const redact = (s) => { let out = String(s); for (const v of values) out = out.split(v).join("[secret]"); return out; };
      const result = await ${handler}(payload, env);
      return { ok: true, logs: logs.map(redact), result: result === undefined ? null : result };
    } catch (e) {
      const message = (e && (e.stack || e.message)) || String(e);
      let text = String(message);
      try { for (const v of valuesOf(await resolve())) text = text.split(v).join("[secret]"); } catch {}
      return { ok: false, logs, error: text.slice(0, 2048) };
    } finally {
      Object.assign(console, original);
    }
  }
}
`;
}

// ---- run -------------------------------------------------------------------

/**
 * Load and run one sandbox invocation.
 *
 * @param loader the Worker Loader binding (`env.LOADER`).
 * @param ctx    the Worker's ExecutionContext — `ctx.exports.SandboxEgress` is the gateway.
 * @param input  { id, code, payload?, handler?, env?, allowHosts?, limits?, timeoutMs?, compatibilityDate? }
 * @returns { status: "ok"|"error"|"timeout", ms, logs, error?, result? } — never throws.
 */
export async function runInSandbox(loader, ctx, input) {
  const started = Date.now();
  const empty = { ms: 0, logs: [] };
  if (!loader || typeof loader.get !== "function") {
    return { ...empty, status: "error", error: "Worker Loader binding is not configured" };
  }
  const code = typeof input.code === "string" ? input.code.trim() : "";
  if (!code) return { ...empty, status: "error", error: "No code to run" };
  if (new TextEncoder().encode(code).byteLength > LIMITS.codeBytes) {
    return { ...empty, status: "error", error: `Code exceeds ${LIMITS.codeBytes} bytes` };
  }

  const hosts = parseAllowHosts(input.allowHosts);
  const limits = {
    cpuMs: clampInt(input.limits?.cpuMs, LIMITS.cpuMs.min, LIMITS.cpuMs.max, DEFAULTS.cpuMs),
    subRequests: clampInt(input.limits?.subRequests, LIMITS.subRequests.min, LIMITS.subRequests.max, DEFAULTS.subRequests),
  };
  const timeoutMs = clampInt(input.timeoutMs, LIMITS.timeoutMs.min, LIMITS.timeoutMs.max, DEFAULTS.timeoutMs);

  // No gateway means no network: `null` cancels both fetch and connect inside the sandbox.
  // `gatewayExport` exists so a test can swap in a deterministic entrypoint without changing
  // the rules under test.
  let globalOutbound = null;
  try {
    const gateway = ctx?.exports?.[input.gatewayExport ?? "SandboxEgress"];
    if (typeof gateway === "function") {
      globalOutbound = gateway({ props: { hosts, ...(input.label ? { label: input.label } : {}) } });
    }
  } catch {
    globalOutbound = null;
  }

  let result = null;
  let status = "ok";
  let error;
  try {
    const worker = loader.get(String(input.id ?? ""), () => ({
      compatibilityDate: input.compatibilityDate ?? DEFAULTS.compatibilityDate,
      mainModule: "index.js",
      modules: {
        "index.js": buildWrapperModule({ handler: input.handler ?? "onEmail" }),
        "user.js": code,
      },
      env: input.env ?? {},
      globalOutbound,
      limits,
    }));
    const entrypoint = worker.getEntrypoint();
    const running = Promise.resolve(entrypoint.run(input.payload ?? null));

    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ __timeout: true }), timeoutMs);
    });
    try {
      result = await Promise.race([running, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (result && result.__timeout) {
      status = "timeout";
      error = `timeout after ${timeoutMs}ms`;
    } else if (!result?.ok) {
      status = "error";
      error = result?.error ?? "sandbox failed";
    }
  } catch (e) {
    const message = e?.message ?? String(e);
    status = /timeout/i.test(message) ? "timeout" : "error";
    error = message.slice(0, 2048);
  }

  return {
    status,
    ms: Date.now() - started,
    logs: Array.isArray(result?.logs) ? result.logs : [],
    ...(error ? { error } : {}),
    ...(result?.result !== undefined ? { result: result.result } : {}),
  };
}
