import type { BodyTarget, SchemaNode } from "@schema-watch/core";
import type { AgentConfig } from "../config.js";

interface PushSnapshotParams {
  method: string;
  pathPattern: string;
  target: BodyTarget;
  statusCode: number;
  schema: SchemaNode;
  previousHash: string;
  affectedFiles: string[];
}

let warnedNoCloudUrl = false;
function warnNoCloudUrlOnce(): void {
  if (warnedNoCloudUrl) return;
  warnedNoCloudUrl = true;
  console.warn(
    "[schema-watch] cloud sync is on but no Cloud server is set (sync.cloudUrl or SCHEMA_WATCH_CLOUD_URL); continuing locally",
  );
}

/**
 * Fire-and-forget sync to the cloud backend (Pro/Team). Never awaited by the
 * capture path and never throws into it - a flaky network shouldn't affect
 * local monitoring, which has to work fully offline.
 */
export function pushCloudSnapshot(config: AgentConfig, params: PushSnapshotParams): void {
  if (!config.sync.apiKey || !config.sync.projectId) return;
  if (!config.sync.cloudUrl) {
    warnNoCloudUrlOnce();
    return;
  }

  fetch(`${config.sync.cloudUrl}/api/projects/${config.sync.projectId}/snapshots`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": config.sync.apiKey },
    body: JSON.stringify(params),
  }).catch((err) => {
    console.warn(`[schema-watch] cloud sync failed (continuing locally): ${(err as Error).message}`);
  });
}
