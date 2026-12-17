import type { ConsumerIndex } from "@schema-watch/core";

/** Mirrors the server's rule for repository names, so a bad name fails here with advice instead of as a 400. */
export const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export type UploadResult =
  | { ok: true; created: boolean; files: number; references: number }
  | { ok: false; message: string };

export interface UploadOptions {
  cloudUrl: string;
  apiKey: string;
  index: ConsumerIndex;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Registers or refreshes a repository's consumer index in Cloud. Meant for the
 * consuming repository's CI on every push, which keeps the stored index
 * current without anyone wiring files between pipelines. Never throws: the
 * caller decides what a failure means.
 */
export async function uploadIndex(options: UploadOptions): Promise<UploadResult> {
  const { index } = options;
  if (!REPO_NAME.test(index.repo)) {
    return {
      ok: false,
      message: `"${index.repo}" cannot be used as a repository name (letters, digits, '.', '_' and '-' only, up to 100 characters). Pass --repo <name>.`,
    };
  }

  const url = `${options.cloudUrl.replace(/\/+$/, "")}/api/consumers/${encodeURIComponent(index.repo)}/index`;
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(url, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-api-key": options.apiKey },
      body: JSON.stringify(index),
      signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
    });
  } catch (err) {
    return { ok: false, message: `Could not reach ${options.cloudUrl}: ${(err as Error).message}` };
  }

  let body: { error?: string; replaced?: boolean; files?: number; references?: number; code?: string } = {};
  try {
    body = (await response.json()) as typeof body;
  } catch {
    // A non-JSON error page: fall through to the status.
  }

  if (response.ok) {
    return { ok: true, created: response.status === 201, files: body.files ?? index.files.length, references: body.references ?? 0 };
  }
  if (response.status === 401) return { ok: false, message: "The API key was not accepted. Check --api-key or SCHEMA_WATCH_API_KEY." };
  if (response.status === 402) {
    return {
      ok: false,
      message: `${body.error ?? "Your plan does not include cross-repository impact in Cloud."} The local \`schema-watch check --index\` workflow needs no plan.`,
    };
  }
  if (response.status === 413) return { ok: false, message: "The index is too large for the server. Index a narrower directory." };
  return { ok: false, message: `Upload failed (${response.status}): ${body.error ?? "no details"}` };
}
