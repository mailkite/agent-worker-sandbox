// Docs: README.md#scripts

import type { SandboxLimits, SandboxOutcome } from "./run.js";

export declare function sha256Hex(text: string): Promise<string>;

export declare function runStoredScript(input: {
  bucket: unknown;
  prefix: string;
  path: string;
  loader: unknown;
  ctx: unknown;
  env?: Record<string, unknown>;
  allowHosts?: string[] | string | null;
  limits?: SandboxLimits;
  timeoutMs?: number;
  payload?: unknown;
  handler?: string;
  id?: string;
}): Promise<SandboxOutcome>;
