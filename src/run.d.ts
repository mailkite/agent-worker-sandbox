// Docs: README.md
// Public types for agent-worker-sandbox. The implementation is plain ESM in src/index.js.

export type SandboxStatus = "ok" | "error" | "timeout";

export type SandboxLimits = {
  /** Active CPU per invocation, 10–250 ms. Default 50. */
  cpuMs?: number;
  /** Outbound subrequests, 1–10. Default 5. */
  subRequests?: number;
};

export type SandboxInput = {
  /** Stable identity for warm reuse and billing. Use `<owner>:<codeHash>`. */
  id: string;
  /** The user's ES module source. Must export `handler`. Max 64 KB. */
  code: string;
  /** Passed to the handler as its first argument. Must be structured-cloneable. */
  payload?: unknown;
  /** Exported function name in `code`. Default `onEmail`. */
  handler?: string;
  /** Bindings the sandbox sees as `env`. Structured-cloneable or service bindings. */
  env?: Record<string, unknown>;
  /** Hosts the sandbox may reach. Empty/omitted = no network at all. */
  allowHosts?: string[] | string | null;
  limits?: SandboxLimits;
  /** Parent-side wall clock. 100–30000 ms. Default 5000. */
  timeoutMs?: number;
  compatibilityDate?: string;
  /** Name of the egress entrypoint on `ctx.exports`. Default `SandboxEgress`. */
  gatewayExport?: string;
  /** Optional tag forwarded to the gateway's props. */
  label?: string;
};

export type SandboxOutcome = {
  status: SandboxStatus;
  ms: number;
  logs: string[];
  error?: string;
  result?: unknown;
};

export type WorkerLoaderLike = {
  get(id: string, getCode: () => unknown): {
    getEntrypoint(): { run(payload: unknown): Promise<unknown> };
  };
};

export declare const DEFAULTS: {
  timeoutMs: number;
  cpuMs: number;
  subRequests: number;
  maxLogs: number;
  maxLogLine: number;
  maxHosts: number;
  compatibilityDate: string;
};

export declare const LIMITS: {
  cpuMs: { min: number; max: number };
  subRequests: { min: number; max: number };
  timeoutMs: { min: number; max: number };
  codeBytes: number;
};

export declare function normalizeHost(value: unknown): string | null;
export declare function isBlockedHost(hostname: string): boolean;
export declare function hostAllowed(hostname: string, allow: readonly string[]): boolean;
export declare function parseAllowHosts(raw: unknown, max?: number): string[];
export declare function clampInt(value: unknown, min: number, max: number, fallback: number): number;
export declare function egressBlockReason(url: string | URL, hosts: readonly string[]): string | null;
export declare function egressFetch(
  request: Request,
  hosts: readonly string[],
  options?: { userAgent?: string },
): Promise<Response>;

export declare function buildWrapperModule(options?: {
  handler?: string;
  maxLogs?: number;
  maxLogLine?: number;
}): string;

export declare function runInSandbox(
  loader: WorkerLoaderLike | undefined | null,
  ctx: { exports?: Record<string, (opts: { props: unknown }) => unknown> } | undefined | null,
  input: SandboxInput,
): Promise<SandboxOutcome>;
