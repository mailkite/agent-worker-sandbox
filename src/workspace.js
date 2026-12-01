// Docs: README.md#workspace
//
// A durable workspace for sandboxed code: text files + one JSON database, stored as objects.
// No filesystem, no container: the same files are visible to every invocation because they
// live outside the isolate.
//
// This module is storage-generic (any R2-like bucket) and has no `cloudflare:workers` import,
// so it can be unit-tested in Node. The entrypoint that exposes it over RPC lives per app.

export const WORKSPACE_DEFAULTS = {
  maxFiles: 50,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 5 * 1024 * 1024,
  /** One reserved file holds the JSON database. */
  jsonDbPath: "data/db.json",
};

const PATH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

/** Reject traversal, absolute paths, backslashes and anything outside the allowed charset. */
export function validWorkspacePath(path) {
  if (typeof path !== "string" || !PATH_RE.test(path)) return false;
  if (path.includes("..") || path.includes("//") || path.startsWith("/") || path.endsWith("/")) return false;
  return true;
}

/** A prefix is a directory: `agents/<id>` and `agents/<id>/` must address the same objects. */
export function workspacePrefix(prefix) {
  const p = String(prefix ?? "");
  if (!p) throw new Error("workspace prefix is required");
  return p.endsWith("/") ? p : `${p}/`;
}

export function workspaceKey(prefix, path) {
  if (!validWorkspacePath(path)) throw new Error(`invalid workspace path: ${path}`);
  return `${workspacePrefix(prefix)}${path}`;
}

/** Every object in the workspace, sorted by path. */
export async function listWorkspaceObjects(bucket, prefix) {
  const base = workspacePrefix(prefix);
  const out = [];
  let cursor;
  for (;;) {
    const page = await bucket.list({ prefix: base, ...(cursor ? { cursor } : {}) });
    for (const object of page.objects ?? []) {
      const path = object.key.slice(base.length);
      if (path) out.push({ path, size: object.size ?? 0, updated: object.uploaded?.toISOString() });
    }
    if (page.truncated && page.cursor) cursor = page.cursor;
    else break;
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** Read one file as text, or null when it does not exist. */
export async function readWorkspaceText(bucket, prefix, path) {
  const object = await bucket.get(workspaceKey(prefix, path));
  return object ? object.text() : null;
}

/**
 * Write one file, enforcing the per-file, file-count and total-byte caps. A cap violation
 * throws; the caller decides whether that is an error result or an HTTP status.
 */
export async function writeWorkspaceText(bucket, prefix, path, content, limits = {}) {
  const maxFiles = limits.maxFiles ?? WORKSPACE_DEFAULTS.maxFiles;
  const maxFileBytes = limits.maxFileBytes ?? WORKSPACE_DEFAULTS.maxFileBytes;
  const maxTotalBytes = limits.maxTotalBytes ?? WORKSPACE_DEFAULTS.maxTotalBytes;
  const key = workspaceKey(prefix, path);
  const text = String(content ?? "");
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes > maxFileBytes) throw new Error(`a file may be at most ${Math.round(maxFileBytes / 1024)} KB`);

  const existing = await listWorkspaceObjects(bucket, prefix);
  const current = existing.find((file) => file.path === path);
  const count = existing.length + (current ? 0 : 1);
  const total = existing.reduce((n, file) => n + file.size, 0) - (current?.size ?? 0) + bytes;
  if (count > maxFiles) throw new Error(`a workspace may hold at most ${maxFiles} files`);
  if (total > maxTotalBytes) throw new Error(`a workspace may hold at most ${Math.round(maxTotalBytes / 1024 / 1024)} MB`);

  await bucket.put(key, text, { httpMetadata: { contentType: "text/plain; charset=utf-8" } });
  return { path, size: bytes };
}

export async function deleteWorkspaceObject(bucket, prefix, path) {
  await bucket.delete(workspaceKey(prefix, path));
  return { ok: true };
}

/**
 * The reserved JSON database, with optimistic concurrency: a writer passes the version it
 * read, and a mismatch is a conflict instead of a silent overwrite.
 */
export async function readWorkspaceJson(bucket, prefix) {
  const text = await readWorkspaceText(bucket, prefix, WORKSPACE_DEFAULTS.jsonDbPath);
  if (text == null) return { value: null, version: 0 };
  try {
    const parsed = JSON.parse(text);
    return { value: parsed?.value ?? null, version: Number(parsed?.version ?? 0) };
  } catch {
    throw new Error(`${WORKSPACE_DEFAULTS.jsonDbPath} is not valid JSON`);
  }
}

export async function writeWorkspaceJson(bucket, prefix, value, expectedVersion, limits = {}) {
  const current = await readWorkspaceJson(bucket, prefix);
  if (expectedVersion != null && Number(expectedVersion) !== current.version) {
    throw new Error(`workspace changed: expected version ${expectedVersion}, found ${current.version}`);
  }
  const version = current.version + 1;
  const written = await writeWorkspaceText(
    bucket,
    prefix,
    WORKSPACE_DEFAULTS.jsonDbPath,
    JSON.stringify({ value, version }),
    limits,
  );
  return { value, version, size: written.size };
}
