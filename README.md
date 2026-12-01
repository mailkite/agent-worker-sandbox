# agent-worker-sandbox

Run untrusted agent code in a **Cloudflare Dynamic Worker** — no container, no VM.

One function, one isolate: scoped `env`, allowlisted egress, per-invocation CPU, wall-clock
timeout, captured logs, redacted secrets. The unit of work is a JavaScript module, not a shell
command, so cold start is milliseconds and cost is measured in CPU-ms.

Used by [MailKite](https://github.com/mailkite/mailkite) inbound functions and
[AgentMailbox](https://github.com/mailkite/agentmailbox) runs.

## Why not the alternatives

| | This library | Inline in your Worker | Container / VM |
|---|---|---|---|
| Blast radius | its own isolate, only the env you pass | your bindings, your identity | microVM |
| Network | loopback gateway, host allowlist | ungated `fetch` | all or nothing |
| Cold start | ms | none | seconds |
| Cost | CPU-ms | your request budget | wall time + RAM + disk |
| Can run code as data | yes | no (`eval` is forbidden) | yes |
| Shell / packages / browser | no | no | yes |

Use a container only when you need a real Linux userland. For "run this handler on this event",
this is cheaper and tighter.

## Install

```sh
npm install github:mailkite/agent-worker-sandbox
```

Requires Workers Paid and a `worker_loaders` binding.

```jsonc
// wrangler.jsonc
{
  "compatibility_flags": ["enable_ctx_exports"],
  "worker_loaders": [{ "binding": "LOADER" }]
}
```

`enable_ctx_exports` is required: without it `ctx.exports` is absent, the loader receives
`globalOutbound: null`, and every `fetch()` inside the sandbox throws.

## Contract

Your code is an ES module exporting one function. No imports, no npm, no filesystem.

```js
// The first argument is whatever the parent passes as `payload`.
// The second is exactly the object the parent passes as `env`.
export async function onEmail(email, env) {
  const res = await fetch(`https://api.example.com/leads`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.TOKEN}` },
    body: JSON.stringify({ subject: email.subject }),
  });
  if (!res.ok) throw new Error(`api ${res.status}`);
  return { ok: true };
}
```

The return value is structured-cloned back to the parent as `outcome.result`. A throw becomes
`outcome.error`; it never becomes an unhandled worker exception.

## Use

```ts
import { runInSandbox } from "agent-worker-sandbox";

export { SandboxEgress } from "agent-worker-sandbox/egress";

export default {
  async fetch(request, env, ctx) {
    const outcome = await runInSandbox(env.LOADER, ctx, {
      id: `fn:${fn.id}:${fn.codeHash}`,   // stable: warm reuse + one billable worker per day
      code: fn.code,
      handler: "onEmail",                 // default
      payload: email,
      env: { TOKEN: await vault.get("TOKEN") },
      allowHosts: ["api.example.com"],    // omit = no network at all
      limits: { cpuMs: 50, subRequests: 5 },
      timeoutMs: 5_000,
    });

    // { status: "ok" | "error" | "timeout", ms, logs, error?, result? }
    return Response.json(outcome);
  },
};
```

### `runInSandbox(loader, ctx, input)`

| Field | Meaning |
|---|---|
| `id` | Stable identity. Use `<owner>:<codeHash>`; a new id means a new billed worker per day. |
| `code` | The module source, max 64 KB. |
| `handler` | Export name to call. Default `onEmail`. |
| `payload` | First argument. Structured-cloneable. |
| `env` | Bindings the sandbox sees. Structured-cloneable values or service bindings. |
| `allowHosts` | Array or CSV. Empty/omitted = no network. |
| `limits.cpuMs` | 10–250, default 50. |
| `limits.subRequests` | 1–10, default 5. |
| `timeoutMs` | 100–30000, default 5000. |
| `gatewayExport` | Egress entrypoint name on `ctx.exports`. Default `SandboxEgress`. |

It never throws. Every outcome is a value the caller can record.

### Workspace

A durable workspace the sandbox reads and writes through RPC. It is not a filesystem: the
files are objects, and they survive because they are outside the isolate.

```js
export async function onEmail(email, env) {
  const note = (await env.WORKSPACE.read("notes.md")) ?? "";
  const { value, version } = await env.WORKSPACE.readJson();      // data/db.json
  await env.WORKSPACE.write("notes.md", note + `\n${email.subject}`);
  await env.WORKSPACE.writeJson({ seen: [...(value?.seen ?? []), email.id] }, version);
}
```

Caps: 50 files, 256 KB per file, 5 MB total. Paths are validated (`..`, absolute paths and
`//` are refused). The JSON DB is optimistic: a stale `version` is a conflict, not a silent
overwrite.

The storage helpers are exported so an app can expose them over its own entrypoint:
`validWorkspacePath`, `listWorkspaceObjects`, `readWorkspaceText`, `writeWorkspaceText`,
`deleteWorkspaceObject`, `readWorkspaceJson`, `writeWorkspaceJson`.

### Scripts

Write a script on one invocation, run it on the next:

```js
const result = await runStoredScript({
  bucket: env.BUCKET, prefix: `agents/${id}/`, path: "scripts/digest.js",
  loader: env.LOADER, ctx, env: { WORKSPACE }, allowHosts: ["api.example.com"],
});
```

The script is loaded as its own Dynamic Worker with the env you pass, so it keeps the same
workspace. Identity is `script:<path>:<sha256(code)>`.

### Tools

`validateToolCall`, `toolSuccess` and `toolFailure` define the RPC contract: 64 KB for
serialized arguments and 64 KB for a serialized result. A larger result is refused, never
truncated. The gateway itself stays in the app, because it owns credentials, allowlists and
audit.

### Egress

`SandboxEgress` enforces, in order:

1. `https:` only.
2. Not an IP literal, `localhost`, `.local`, `.internal`, or a cloud metadata host.
3. A non-empty allowlist.
4. The host on it (`*.example.com` covers subdomains).

Redirects are returned to the sandbox, not followed, so a `302` cannot walk around the
allowlist. The per-sandbox allowlist arrives through `ctx.props.hosts`, so one tenant's sandbox
cannot reach another's hosts.

If you need a different props shape or extra headers, import `egressFetch` and write your own
entrypoint — the rules are one function, not a class.

### Secrets and log redaction

Pass plain values in `env`, or a capability with an `all()` method as `env.SECRETS`. The wrapper
resolves `SECRETS.all()` per run and passes the merged object to the handler. Any value of six
characters or more is redacted from captured logs and error text as `[secret]`.

Captured logs: 20 lines, 2,000 characters each. `console.log/warn/error/info` are captured; the
originals are restored afterwards.

## Example

`examples/worker` is a real Worker exposing `POST /run`, plus a deterministic `TestEgress` so
tests never touch the network.

```sh
npm run dev        # wrangler dev on the example
npm test           # unit: pure rules + config assembly, fake loader
npm run test:e2e   # spawns wrangler dev, drives the sandbox end to end
```

The e2e suite proves what unit tests cannot: the loader really loads the module, RPC runs the
handler, `env` arrives, egress interception was active, and the CPU/wall limits hold. It needs
no cloud account and no deploy.

Compatibility date note: pin `compatibilityDate` to a date your local workerd supports. This
library defaults to `2026-11-01`; a newer date fails in `wrangler dev` with
`newest date supported by this server binary is …`.

## Cost

At 1,000 runs, any duration: **$0**. Included per month: 1,000 unique Dynamic Workers, 10M
requests, 30M CPU-ms. Cost scales with CPU, not wall time — see the pricing note in the
integration docs.

## Limits

- No shell, filesystem, packages, browser, or native binaries.
- State belongs in R2/D1/Durable Objects, not in the sandbox.
- One handler per invocation; the parent owns retries and run records.
- JavaScript (and Python/Wasm via `WorkerCode` modules, not exposed here).

## License

MIT
