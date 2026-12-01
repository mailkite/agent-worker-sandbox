// Docs: README.md#scripts
//
// Run a script that lives in the workspace. The script is data, not a deployed module: the
// agent writes it on one invocation, and this loads it as its own Dynamic Worker on the next.
// The script gets the same capability env the caller passes (workspace, tools), so it can keep
// reading and writing the state that outlives it.

import { runInSandbox } from "./run.js";
import { readWorkspaceText, validWorkspacePath } from "./workspace.js";

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * @param {object} input
 * @param {object} input.bucket   R2-like bucket the workspace lives in
 * @param {string} input.prefix   workspace directory, e.g. `agents/<id>/`
 * @param {string} input.path     script path inside the workspace
 * @param {object} input.loader   Worker Loader binding
 * @param {object} input.ctx      context with `exports` (gateway)
 * @param {object} [input.env]    capabilities/secrets the script sees
 * @param {string[]} [input.allowHosts]
 * @param {object} [input.limits]
 * @param {number} [input.timeoutMs]
 * @param {unknown} [input.payload]
 * @param {string} [input.handler] export the script must define; default `main`
 * @param {string} [input.id]      stable namespace for the sandbox identity
 */
export async function runStoredScript(input) {
  const { bucket, prefix, path, loader, ctx, env, allowHosts, limits, timeoutMs, payload, handler = "main", id = "script" } = input;
  if (!validWorkspacePath(path)) {
    return { status: "error", ms: 0, logs: [], error: `invalid script path: ${path}` };
  }
  const code = await readWorkspaceText(bucket, prefix, path);
  if (code == null) {
    return { status: "error", ms: 0, logs: [], error: `${path} does not exist in the workspace` };
  }
  const hash = await sha256Hex(code);
  return runInSandbox(loader, ctx, {
    id: `${id}:${path}:${hash}`,
    code,
    handler,
    payload: payload ?? null,
    env: env ?? {},
    allowHosts: allowHosts ?? [],
    limits,
    timeoutMs,
    label: path,
  });
}
