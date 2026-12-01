// Docs: README.md#tools
//
// The RPC contract a sandbox uses to call a tool. The gateway itself is app-specific (it owns
// credentials, allowlists and audit), but the request shape and the size caps are not: a tool
// argument that cannot be serialized, or a result larger than the cap, is a bug either way.

export const TOOL_LIMITS = {
  /** Serialized arguments, in bytes. */
  argumentBytes: 64 * 1024,
  /** Serialized result, in bytes. A larger result is refused rather than truncated. */
  resultBytes: 64 * 1024,
};

/** Validate the shape a sandbox sends to a tool gateway. */
export function validateToolCall(input) {
  if (!input || typeof input !== "object") return { ok: false, error: "tool call must be an object" };
  const serverId = input.server_id ?? input.server;
  const tool = input.tool;
  if (typeof serverId !== "string" || !serverId) return { ok: false, error: "server_id is required" };
  if (typeof tool !== "string" || !tool) return { ok: false, error: "tool is required" };

  const args = input.arguments ?? input.args ?? {};
  if (typeof args !== "object" || Array.isArray(args)) return { ok: false, error: "arguments must be an object" };

  let serialized;
  try {
    serialized = JSON.stringify(args);
  } catch {
    return { ok: false, error: "arguments are not JSON-serializable" };
  }
  if (new TextEncoder().encode(serialized).byteLength > TOOL_LIMITS.argumentBytes) {
    return { ok: false, error: `arguments exceed ${TOOL_LIMITS.argumentBytes / 1024} KB` };
  }
  return { ok: true, request: { server_id: serverId, tool, arguments: args } };
}

/** A refusal or failure in the shape the sandbox expects. */
export function toolFailure(error, code = "tool_error") {
  return { ok: false, error: String(error), code, result: null, is_error: true };
}

/** A successful call, refusing a result too large to reason over. */
export function toolSuccess(result, { isError = false } = {}) {
  let serialized;
  try {
    serialized = JSON.stringify(result ?? null);
  } catch {
    return toolFailure("result is not JSON-serializable");
  }
  if (new TextEncoder().encode(serialized).byteLength > TOOL_LIMITS.resultBytes) {
    return toolFailure(`result exceeds ${TOOL_LIMITS.resultBytes / 1024} KB`);
  }
  return { ok: true, error: null, result: result ?? null, is_error: isError };
}
