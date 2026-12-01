// Docs: README.md#egress
//
// The WorkerEntrypoint consumers export so the loader can route a sandbox's outbound requests
// through the allowlist. Kept apart from ./index.js because that import ("cloudflare:workers")
// only resolves inside the Workers runtime, and the rest of the library must stay testable in
// Node.

import { WorkerEntrypoint } from "cloudflare:workers";
import { egressFetch } from "./index.js";

export class SandboxEgress extends WorkerEntrypoint {
  async fetch(request) {
    const props = this.ctx?.props ?? {};
    return egressFetch(request, props.hosts ?? [], { userAgent: props.userAgent });
  }
}
