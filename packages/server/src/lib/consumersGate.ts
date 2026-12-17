import { limitError, teamUsage, type LimitVerdict } from "./limits.js";

/**
 * Cross-repository impact in Cloud is a Team-plan feature: the limit is 0 on
 * Free and Pro, so "included in the plan" is simply "limit is not 0". The
 * local `schema-watch index` and `check --index` are never gated.
 */
export async function planIncludesImpact(teamId: string): Promise<boolean> {
  return (await teamUsage(teamId)).consumerRepos.limit !== 0;
}

export async function mayWriteConsumerRepo(
  teamId: string,
  replacing: boolean,
): Promise<{ allowed: true } | { allowed: false; status: number; body: unknown }> {
  const usage = await teamUsage(teamId);
  const entry = usage.consumerRepos;
  const verdict: LimitVerdict = { allowed: !entry.exceeded, usage: entry, plan: usage.plan, resetsAt: usage.resetsAt };

  // Not in the plan at all: refuse even a replacement, so a downgraded team cannot keep feeding the registry.
  if (entry.limit === 0) return { allowed: false, status: 402, body: limitError("consumerRepos", verdict) };
  // A replacement does not need a new slot.
  if (!replacing && entry.exceeded) return { allowed: false, status: 402, body: limitError("consumerRepos", verdict) };
  return { allowed: true };
}
