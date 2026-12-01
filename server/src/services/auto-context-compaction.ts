import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issues } from "@paperclipai/db";
import { isConversation } from "../lib/conversation-wake-policy.js";
import {
  ContextCompactionError,
  contextCompactionService,
  isContextCompactionRun,
  type WakeupFn,
} from "./context-compaction.js";
import { issueContextUsage } from "./issue-context-usage.js";

export const DEFAULT_AUTO_COMPACTION_THRESHOLD_PERCENT = 80;

const DISABLING_WORDS = new Set(["false", "0", "no", "off"]);

export interface AutoContextCompactionPolicy {
  enabled: boolean;
  thresholdPercent: number;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function isEnabled(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return !DISABLING_WORDS.has(value.trim().toLowerCase());
  return true;
}

function readThresholdPercent(value: unknown): number {
  const isUsablePercent = typeof value === "number" && Number.isFinite(value) && value >= 1 && value <= 99;
  return isUsablePercent ? value : DEFAULT_AUTO_COMPACTION_THRESHOLD_PERCENT;
}

export function readAutoContextCompactionPolicy(runtimeConfig: unknown): AutoContextCompactionPolicy {
  const setting = asRecord(asRecord(asRecord(runtimeConfig).heartbeat).autoCompactContext);
  return { enabled: isEnabled(setting.enabled), thresholdPercent: readThresholdPercent(setting.thresholdPercent) };
}

export function contextIsNearWindowLimit(
  reading: { usedTokens: number; windowTokens: number },
  thresholdPercent: number,
): boolean {
  if (reading.windowTokens < 1) return false;
  return reading.usedTokens * 100 >= reading.windowTokens * thresholdPercent;
}

export type AutoContextCompactionOutcome =
  | { requested: true; compactionRunId: string }
  | { requested: false; reason: string };

export function autoContextCompactionService(db: Db, deps: { wakeup: WakeupFn }) {
  const compaction = contextCompactionService(db, deps);

  async function afterRun(input: {
    run: { id: string; companyId: string; agentId: string; status: string; contextSnapshot: unknown };
    agent: { runtimeConfig: unknown };
    issueId: string | null;
  }): Promise<AutoContextCompactionOutcome> {
    const { run, agent, issueId } = input;
    const skip = (reason: string): AutoContextCompactionOutcome => ({ requested: false, reason });
    if (run.status !== "succeeded") return skip("run_not_succeeded");
    if (isContextCompactionRun(run.contextSnapshot)) return skip("compaction_run");
    if (!issueId) return skip("no_issue");
    const policy = readAutoContextCompactionPolicy(agent.runtimeConfig);
    if (!policy.enabled) return skip("disabled");

    const issue = await db
      .select({
        id: issues.id,
        assigneeAgentId: issues.assigneeAgentId,
        status: issues.status,
        conversationAgentId: issues.conversationAgentId,
        conversationUserId: issues.conversationUserId,
      })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)))
      .then((rows) => rows[0] ?? null);
    if (!issue) return skip("issue_not_found");
    if (issue.assigneeAgentId !== run.agentId) return skip("assignee_changed");
    if (isConversation(issue)) return skip("conversation");

    const reading = await issueContextUsage(db, run.companyId, issue);
    if (!reading || reading.runId !== run.id) return skip("no_reading_from_this_run");
    if (!contextIsNearWindowLimit(reading, policy.thresholdPercent)) return skip("below_threshold");

    try {
      const accepted = await compaction.request({
        companyId: run.companyId,
        issue,
        userId: null,
        triggeringRunId: run.id,
        contextTokensBefore: reading.usedTokens,
      });
      return { requested: true, compactionRunId: accepted.runId };
    } catch (error) {
      if (error instanceof ContextCompactionError) return skip(error.code);
      throw error;
    }
  }

  return { afterRun };
}
