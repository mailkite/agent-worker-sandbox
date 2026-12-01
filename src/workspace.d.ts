// Docs: README.md#workspace

export type WorkspaceFile = { path: string; size: number; updated?: string };
export type WorkspaceLimits = {
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
};

export declare const WORKSPACE_DEFAULTS: {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  jsonDbPath: string;
};

export declare function validWorkspacePath(path: string): boolean;
export declare function workspacePrefix(prefix: string): string;
export declare function workspaceKey(prefix: string, path: string): string;
export declare function listWorkspaceObjects(bucket: unknown, prefix: string): Promise<WorkspaceFile[]>;
export declare function readWorkspaceText(bucket: unknown, prefix: string, path: string): Promise<string | null>;
export declare function writeWorkspaceText(
  bucket: unknown,
  prefix: string,
  path: string,
  content: string,
  limits?: WorkspaceLimits,
): Promise<{ path: string; size: number }>;
export declare function deleteWorkspaceObject(bucket: unknown, prefix: string, path: string): Promise<{ ok: boolean }>;
export declare function readWorkspaceJson(bucket: unknown, prefix: string): Promise<{ value: unknown; version: number }>;
export declare function writeWorkspaceJson(
  bucket: unknown,
  prefix: string,
  value: unknown,
  expectedVersion?: number,
  limits?: WorkspaceLimits,
): Promise<{ value: unknown; version: number; size: number }>;
