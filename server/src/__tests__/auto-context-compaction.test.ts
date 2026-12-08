import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, createDb, heartbeatRunEvents, heartbeatRuns, issues } from "@paperclipai/db";
import {
  DEFAULT_AUTO_COMPACTION_THRESHOLD_PERCENT,
  autoContextCompactionService,
  contextIsNearWindowLimit,
  readAutoContextCompactionPolicy,
} from "../services/auto-context-compaction.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("auto context compaction policy", () => {
  it("is on at the default threshold when the agent configures nothing", () => {
    expect(readAutoContextCompactionPolicy(null)).toEqual({
      enabled: true,
      thresholdPercent: DEFAULT_AUTO_COMPACTION_THRESHOLD_PERCENT,
    });
    expect(readAutoContextCompactionPolicy({ heartbeat: {} })).toEqual({
      enabled: true,
      thresholdPercent: DEFAULT_AUTO_COMPACTION_THRESHOLD_PERCENT,
    });
  });

  it("reads an agent's own threshold and opt-out from the heartbeat runtime config", () => {
    expect(readAutoContextCompactionPolicy({ heartbeat: { autoCompactContext: { thresholdPercent: 70 } } }))
      .toEqual({ enabled: true, thresholdPercent: 70 });
    expect(readAutoContextCompactionPolicy({ heartbeat: { autoCompactContext: { enabled: false } } }).enabled)
      .toBe(false);
    expect(readAutoContextCompactionPolicy({ heartbeat: { autoCompactContext: { enabled: "off" } } }).enabled)
      .toBe(false);
  });

  it("falls back to the default for a threshold outside 1 to 99 percent", () => {
    for (const thresholdPercent of [0, 100, 150, -5, "high", Number.NaN]) {
      expect(readAutoContextCompactionPolicy({ heartbeat: { autoCompactContext: { thresholdPercent } } }).thresholdPercent)
        .toBe(DEFAULT_AUTO_COMPACTION_THRESHOLD_PERCENT);
    }
  });
});

describe("context nearing the window limit", () => {
  it("is true at or past the threshold share of the window", () => {
    expect(contextIsNearWindowLimit({ usedTokens: 160_000, windowTokens: 200_000 }, 80)).toBe(true);
    expect(contextIsNearWindowLimit({ usedTokens: 190_000, windowTokens: 200_000 }, 80)).toBe(true);
  });

  it("is false below the threshold, so ordinary responses never compact", () => {
    expect(contextIsNearWindowLimit({ usedTokens: 159_999, windowTokens: 200_000 }, 80)).toBe(false);
    expect(contextIsNearWindowLimit({ usedTokens: 0, windowTokens: 200_000 }, 80)).toBe(false);
  });

  it("is false when the provider reported no usable window", () => {
    expect(contextIsNearWindowLimit({ usedTokens: 10, windowTokens: 0 }, 80)).toBe(false);
  });
});

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

suite("auto context compaction after a run", () => {
  let db: ReturnType<typeof createDb>;
  let temporaryDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    temporaryDb = await startEmbeddedPostgresTestDatabase("auto-context-compaction-");
    db = createDb(temporaryDb.connectionString);
  }, 60_000);
  afterAll(async () => { await temporaryDb?.cleanup(); });

  const windowTokens = 200_000;

  async function finishedRun(options: {
    usedTokens: number | null;
    runtimeConfig?: Record<string, unknown>;
    issueStatus?: string;
    adapterConfig?: Record<string, unknown>;
    conversation?: boolean;
    runStatus?: string;
    contextSnapshot?: Record<string, unknown>;
  }) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(authUsers).values({ id: "auto-compaction-owner", name: "Owner", email: "auto-compaction-owner@paperclip.test",
      createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companies).values({ id: companyId, name: "Auto compaction", issuePrefix: `A${companyId.slice(0, 6)}` });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Claudia", role: "engineer", status: "idle", adapterType: "paperclip_runner",
      adapterConfig: options.adapterConfig ?? { provider: "acpx", acpxAgent: "claude" },
      runtimeConfig: options.runtimeConfig ?? {},
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Long task", status: options.issueStatus ?? "in_progress", assigneeAgentId: agentId,
      ...(options.conversation
        ? { conversationAgentId: agentId, conversationUserId: "auto-compaction-owner", conversationState: "waiting", responsibleUserId: "auto-compaction-owner" }
        : {}),
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, scopeKind: "issue", issueId, status: options.runStatus ?? "succeeded",
      contextSnapshot: options.contextSnapshot ?? { issueId },
    });
    if (options.usedTokens !== null) {
      await db.insert(heartbeatRunEvents).values({
        companyId, agentId, runId, seq: 1, stream: "system", level: "info", eventType: "item.completed",
        payload: { prpEvent: { schema: "paperclip.prp.event.v1", runId, normalizedSessionId: "session-1", eventType: "item.completed",
          payload: { kind: "usage", usage: { total: { inputTokens: 10 }, context: { usedTokens: options.usedTokens, windowTokens } } } } },
      });
    }
    const agent = { runtimeConfig: options.runtimeConfig ?? {} };
    const run = { id: runId, companyId, agentId, status: options.runStatus ?? "succeeded",
      contextSnapshot: options.contextSnapshot ?? { issueId } };
    return { companyId, agentId, issueId, runId, agent, run };
  }

  function service() {
    const wakeup = vi.fn(async (..._args: unknown[]) => ({ id: randomUUID() }));
    return { wakeup, service: autoContextCompactionService(db, { wakeup }) };
  }

  it("queues a system compaction run when the finished run left the context near the window limit", async () => {
    const { agentId, issueId, runId, agent, run } = await finishedRun({ usedTokens: 170_000 });
    const { wakeup, service: auto } = service();
    const outcome = await auto.afterRun({ run, agent, issueId });
    expect(outcome).toMatchObject({ requested: true });
    expect(wakeup).toHaveBeenCalledWith(agentId, expect.objectContaining({
      reason: "context_compaction",
      requestedByActorType: "system",
      idempotencyKey: `context_compaction:${runId}`,
      allowRunCoalescing: false,
      contextSnapshot: expect.objectContaining({ issueId, contextCompactionTokensBefore: 170_000 }),
    }));
    expect(wakeup.mock.calls[0]?.[1]).not.toHaveProperty("manualUserWake");
  });

  it("leaves an ordinary response alone while the context is below the threshold", async () => {
    const { issueId, agent, run } = await finishedRun({ usedTokens: 90_000 });
    const { wakeup, service: auto } = service();
    expect(await auto.afterRun({ run, agent, issueId })).toEqual({ requested: false, reason: "below_threshold" });
    expect(wakeup).not.toHaveBeenCalled();
  });

  it("honours an agent's own threshold and its opt-out", async () => {
    const lower = await finishedRun({ usedTokens: 120_000, runtimeConfig: { heartbeat: { autoCompactContext: { thresholdPercent: 55 } } } });
    const { wakeup, service: auto } = service();
    expect(await auto.afterRun({ run: lower.run, agent: lower.agent, issueId: lower.issueId })).toMatchObject({ requested: true });

    const optedOut = await finishedRun({ usedTokens: 190_000, runtimeConfig: { heartbeat: { autoCompactContext: { enabled: false } } } });
    expect(await auto.afterRun({ run: optedOut.run, agent: optedOut.agent, issueId: optedOut.issueId }))
      .toEqual({ requested: false, reason: "disabled" });
    expect(wakeup).toHaveBeenCalledTimes(1);
  });

  it("skips tasks nobody will resume, compaction runs, failed runs, and runs without their own reading", async () => {
    const { service: auto, wakeup } = service();
    const closed = await finishedRun({ usedTokens: 190_000, issueStatus: "done" });
    expect(await auto.afterRun({ run: closed.run, agent: closed.agent, issueId: closed.issueId }))
      .toEqual({ requested: false, reason: "task_closed" });

    const compaction = await finishedRun({ usedTokens: 190_000, contextSnapshot: { contextCompactionRequestId: "req-1" } });
    expect(await auto.afterRun({ run: compaction.run, agent: compaction.agent, issueId: compaction.issueId }))
      .toEqual({ requested: false, reason: "compaction_run" });

    const failed = await finishedRun({ usedTokens: 190_000, runStatus: "failed" });
    expect(await auto.afterRun({ run: failed.run, agent: failed.agent, issueId: failed.issueId }))
      .toEqual({ requested: false, reason: "run_not_succeeded" });

    const silent = await finishedRun({ usedTokens: null });
    expect(await auto.afterRun({ run: silent.run, agent: silent.agent, issueId: silent.issueId }))
      .toEqual({ requested: false, reason: "no_reading_from_this_run" });

    const staleReading = await finishedRun({ usedTokens: 190_000 });
    expect(await auto.afterRun({ run: { ...staleReading.run, id: randomUUID() }, agent: staleReading.agent, issueId: staleReading.issueId }))
      .toEqual({ requested: false, reason: "no_reading_from_this_run" });
    expect(wakeup).not.toHaveBeenCalled();
  });

  it("skips harnesses that cannot compact on request and agent chat conversations", async () => {
    const { service: auto, wakeup } = service();
    const unsupported = await finishedRun({ usedTokens: 190_000, adapterConfig: { provider: "opencode" } });
    expect(await auto.afterRun({ run: unsupported.run, agent: unsupported.agent, issueId: unsupported.issueId }))
      .toEqual({ requested: false, reason: "unsupported" });
    const conversation = await finishedRun({ usedTokens: 190_000, conversation: true });
    expect(await auto.afterRun({ run: conversation.run, agent: conversation.agent, issueId: conversation.issueId }))
      .toEqual({ requested: false, reason: "conversation" });
    expect(wakeup).not.toHaveBeenCalled();
  });

  it("yields to a run that is already waiting for the agent", async () => {
    const { companyId, agentId, issueId, agent, run } = await finishedRun({ usedTokens: 190_000 });
    await db.insert(heartbeatRuns).values({ id: randomUUID(), companyId, agentId, scopeKind: "issue", issueId, status: "queued" });
    const { wakeup, service: auto } = service();
    expect(await auto.afterRun({ run, agent, issueId })).toEqual({ requested: false, reason: "agent_busy" });
    expect(wakeup).not.toHaveBeenCalled();
  });
});
