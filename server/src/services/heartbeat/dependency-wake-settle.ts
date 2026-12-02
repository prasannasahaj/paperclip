export const DEPENDENCY_WAKE_SETTLE_ENV_VAR = "PAPERCLIP_DEPENDENCY_WAKE_SETTLE_MS";

export const DEPENDENCY_WAKE_SETTLE_MAX_MS = 30 * 60_000;

export const DEPENDENCY_WAKE_SETTLE_REASONS: ReadonlySet<string> = new Set([
  "issue_children_completed",
  "issue_blockers_resolved",
]);

export function readDependencyWakeSettleMs(env: Record<string, string | undefined>): number {
  const parsed = Number(env[DEPENDENCY_WAKE_SETTLE_ENV_VAR]);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(Math.floor(parsed), DEPENDENCY_WAKE_SETTLE_MAX_MS);
}

export interface DependencyWakeSettleCandidate {
  reason: string | null;
  status: string;
  requestedAt: Date;
}

export function isDependencyWakeSettleCandidate(candidate: DependencyWakeSettleCandidate): boolean {
  return candidate.status === "queued" &&
    candidate.reason !== null &&
    DEPENDENCY_WAKE_SETTLE_REASONS.has(candidate.reason);
}

export function dependencyWakeSettleDueAt(candidate: DependencyWakeSettleCandidate, windowMs: number): number | null {
  if (windowMs <= 0 || !isDependencyWakeSettleCandidate(candidate)) return null;
  return candidate.requestedAt.getTime() + windowMs;
}

export function isDependencyWakeSettling(candidate: DependencyWakeSettleCandidate, windowMs: number, now: number): boolean {
  const dueAt = dependencyWakeSettleDueAt(candidate, windowMs);
  return dueAt !== null && dueAt > now;
}
