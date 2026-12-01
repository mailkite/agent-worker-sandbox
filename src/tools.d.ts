// Docs: README.md#tools

export declare const TOOL_LIMITS: { argumentBytes: number; resultBytes: number };

export type ToolCallValidation =
  | { ok: true; request: { server_id: string; tool: string; arguments: Record<string, unknown> } }
  | { ok: false; error: string };

export declare function validateToolCall(input: unknown): ToolCallValidation;

export type ToolOutcome =
  | { ok: true; error: null; result: unknown; is_error: boolean }
  | { ok: false; error: string; code: string; result: null; is_error: true };

export declare function toolFailure(error: unknown, code?: string): ToolOutcome;
export declare function toolSuccess(result: unknown, options?: { isError?: boolean }): ToolOutcome;
