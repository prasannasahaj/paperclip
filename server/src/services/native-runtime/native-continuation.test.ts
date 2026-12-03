import { describe, expect, it } from "vitest";
import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";
import { buildNativeContinuationPrompt } from "./native-continuation.js";

const previousRunId = "previous-run";
const OLD_HISTORY = "EARLIER_THREAD_TEXT ".repeat(500);
const NEW_COMMENT = "Merged, please continue with the release notes.";
const issue = { title: "Release", description: null };

const message = (id: string, body: string) => ({
  id, body, authorType: "user", authorId: "board", createdAt: "2026-12-03T00:00:00Z",
  updatedAt: "2026-12-03T00:00:00Z", deleted: false, sourceTrust: null,
});

function wakeFor(reason: string, options: { newMessages?: boolean; extra?: Record<string, unknown> } = {}) {
  const newMessages = options.newMessages ?? true;
  const continuation: ExecutionContinuationEnvelope = {
    version: 1, companyId: "company", issueId: "issue", objective: "Release",
    trigger: { reason, interactionId: null, sourceRunId: null },
    originCommentIds: [], messages: [message("old", OLD_HISTORY), message("new", NEW_COMMENT)],
    resumeDelta: { baseRunId: previousRunId, messages: newMessages ? [message("new", NEW_COMMENT)] : [] },
    humanResponses: [], interactionOutcomes: [], completedWork: null, unresolvedInteractionIds: [],
    coverage: { kind: "full_task_history", throughCommentId: "new", summaryThroughCommentId: null },
  };
  return { reason, executionContinuation: continuation, ...options.extra };
}

function compactPrompt(wake: unknown): string | null {
  return buildNativeContinuationPrompt({ wakePayload: wake, previousRunId, issue, previousIssue: issue });
}

const WAKE_EVENT_REASONS = [
  "issue_blockers_resolved",
  "issue_blocker_stalled",
  "issue_monitor_due",
  "issue_execution_promoted",
  "issue_reopened_via_comment",
];

describe("compact continuation for wake events that carry no thread history of their own", () => {
  it.each(WAKE_EVENT_REASONS)("%s resumes with only the new messages and names the wake reason", (reason) => {
    const prompt = compactPrompt(wakeFor(reason));
    expect(prompt).not.toBeNull();
    const events = JSON.parse(prompt!);
    expect(events.wakeReason).toBe(reason);
    expect(prompt).toContain(NEW_COMMENT);
    expect(prompt).not.toContain("EARLIER_THREAD_TEXT");
  });

  it.each(WAKE_EVENT_REASONS)("%s still resumes compactly when no new message arrived", (reason) => {
    const prompt = compactPrompt(wakeFor(reason, { newMessages: false }));
    expect(prompt).not.toBeNull();
    expect(JSON.parse(prompt!)).toMatchObject({ wakeReason: reason, messages: [] });
  });

  it("carries the stalled blocker and its recovery action", () => {
    const blockerStall = {
      stalledIssueId: "blocker-1", stalledIssueIdentifier: "TAC-1", stalledIssueTitle: "Build step",
      stalledIssueStatus: "blocked", relation: "blocker",
      recoveryAction: { kind: "board_retry", cause: "run_failed", status: "open", ownerType: "board", nextAction: "Press Retry" },
    };
    const prompt = compactPrompt(wakeFor("issue_blocker_stalled", { newMessages: false, extra: { blockerStall } }));
    expect(JSON.parse(prompt!).blockerStall).toMatchObject({ stalledIssueIdentifier: "TAC-1", relation: "blocker" });
  });

  it("does not name a wake reason for the comment wakes that already resume compactly", () => {
    const events = JSON.parse(compactPrompt(wakeFor("issue_commented"))!);
    expect(events).not.toHaveProperty("wakeReason");
  });

  it.each([
    ["recovery", { recovery: { cause: "run_failed" } }],
    ["execution stage", { executionStage: { wakeRole: "reviewer", stageId: "s1", stageType: "review", currentParticipant: null, returnAssignee: null, lastDecisionOutcome: null, allowedActions: [] } }],
    ["fallback fetch", { fallbackFetchNeeded: true }],
  ])("keeps the full bootstrap when the wake carries %s", (_label, extra) => {
    expect(compactPrompt(wakeFor("issue_blockers_resolved", { extra }))).toBeNull();
  });

  it("keeps the full bootstrap for a wake reason outside the compact set", () => {
    expect(compactPrompt(wakeFor("issue_assigned"))).toBeNull();
  });

  it("keeps the full bootstrap when the delta was built against another run", () => {
    const wake = wakeFor("issue_blockers_resolved");
    expect(buildNativeContinuationPrompt({ wakePayload: wake, previousRunId: "other-run", issue, previousIssue: issue })).toBeNull();
  });
});
