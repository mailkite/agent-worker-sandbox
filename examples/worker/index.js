// Docs: ../../README.md#example
//
// A minimal Worker that exposes the sandbox over HTTP so the library can be exercised end to
// end under `wrangler dev`. Two egress entrypoints are exported:
//   - SandboxEgress: the real gateway (forwards allowlisted https requests)
//   - TestEgress:    a deterministic gateway that answers locally, so tests never need the network

import { WorkerEntrypoint } from "cloudflare:workers";
import { egressBlockReason, hostAllowed, runInSandbox } from "../../src/index.js";
import { SandboxEgress } from "../../src/egress.js";

export { SandboxEgress };

export class TestEgress extends WorkerEntrypoint {
  async fetch(request) {
    const url = new URL(request.url);
    const hosts = this.ctx?.props?.hosts ?? [];
    const reason = egressBlockReason(url, hosts);
    if (reason) return new Response(`blocked: ${reason}`, { status: 403 });
    if (!hostAllowed(url.hostname, hosts)) return new Response("blocked", { status: 403 });
    return new Response(`allowed ${url.hostname}`, { status: 200 });
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return Response.json({ ok: true });
    if (url.pathname !== "/run" || request.method !== "POST") {
      return Response.json({ error: "POST /run" }, { status: 404 });
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "invalid json" }, { status: 400 });
    }
    const outcome = await runInSandbox(env.LOADER, ctx, body);
    return Response.json(outcome);
  },
};
