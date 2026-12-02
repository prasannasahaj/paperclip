import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  environments,
  executionWorkspaces,
  heartbeatRuns,
  instanceSettings,
  issues,
  projectWorkspaces,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  createHeartbeatRetries,
  WorkspaceBusyDeferral,
  type HeartbeatRetryDependencies,
} from "../services/heartbeat/retries.ts";
import {
  deferWhileFeatureWorkspaceHeld,
  selectHeartbeatEnvironment,
  type HeartbeatEnvironmentSelectionInput,
} from "../services/heartbeat/environment-selection.ts";
import { ConfigurationIncompleteFailure } from "../services/heartbeat/run-preparation.ts";
import { environmentService } from "../services/environments.ts";
import { executionWorkspaceService } from "../services/execution-workspaces.ts";
import { instanceSettingsService } from "../services/instance-settings.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const featureScopePolicy = { enabled: true, taskWorkspaceScope: "feature" };
const taskScopePolicy = { enabled: true, taskWorkspaceScope: "task" };
const isolatedWorktreeSettings = { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree", baseRef: "origin/main" } };

describeEmbeddedPostgres("feature workspace concurrency", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-feature-workspace-concurrency-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.update(executionWorkspaces).set({ sourceIssueId: null });
    await db.update(issues).set({ parentId: null, executionRunId: null, executionWorkspaceId: null });
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(environments);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function findExecutionWorkspaceHolder() {
    return createHeartbeatRetries(db, {} as HeartbeatRetryDependencies).findExecutionWorkspaceHolder;
  }

  async function seedFeature(policy: Record<string, unknown>) {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const rootIssueId = randomUUID();
    const childIssueId = randomUUID();
    const workspaceId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Paperclip", issuePrefix: `C${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Engineer", role: "engineer", status: "active", adapterType: "process", adapterConfig: {},
    });
    await db.insert(projects).values({
      id: projectId, companyId, name: "Feature project", status: "in_progress", executionWorkspacePolicy: policy,
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId, companyId, projectId, name: "Primary workspace", isPrimary: true, sharedWorkspaceKey: "workspace-key",
    });
    await db.insert(issues).values({
      id: rootIssueId, companyId, projectId, projectWorkspaceId, title: "Feature root", status: "in_progress", priority: "medium",
      executionWorkspaceSettings: isolatedWorktreeSettings,
    });
    await db.insert(executionWorkspaces).values({
      id: workspaceId, companyId, projectId, projectWorkspaceId, sourceIssueId: rootIssueId, mode: "isolated_workspace",
      strategyType: "git_worktree", name: "Feature worktree", status: "active", branchName: "feature-root",
      providerType: "git_worktree", providerRef: `/tmp/${workspaceId}`,
    });
    await db.update(issues).set({ executionWorkspaceId: workspaceId, executionWorkspacePreference: "reuse_existing" })
      .where(eq(issues.id, rootIssueId));
    await db.insert(issues).values({
      id: childIssueId, companyId, projectId, projectWorkspaceId, parentId: rootIssueId, title: "Feature child",
      status: "in_progress", priority: "medium", assigneeAgentId: agentId, executionWorkspaceSettings: isolatedWorktreeSettings,
      executionWorkspaceId: workspaceId, executionWorkspacePreference: "reuse_existing",
    });
    return { companyId, projectId, rootIssueId, childIssueId, workspaceId, agentId };
  }

  async function startRun(fixture: { companyId: string; agentId: string }, issueId: string) {
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: fixture.companyId, agentId: fixture.agentId, invocationSource: "assignment", status: "running",
      startedAt: new Date(), contextSnapshot: { issueId },
    }).returning();
    return run!;
  }

  function deferral(fixture: { companyId: string }, input: { issueId: string; executionWorkspaceId: string; run: typeof heartbeatRuns.$inferSelect }) {
    return deferWhileFeatureWorkspaceHeld(db, {
      companyId: fixture.companyId,
      issueId: input.issueId,
      executionWorkspaceId: input.executionWorkspaceId,
      run: input.run,
      wasIssueAssignee: true,
      findExecutionWorkspaceHolder: findExecutionWorkspaceHolder(),
    });
  }

  async function selectEnvironmentForChildRun(
    fixture: Awaited<ReturnType<typeof seedFeature>>,
    run: typeof heartbeatRuns.$inferSelect,
  ) {
    const [child] = await db.select().from(issues).where(eq(issues.id, fixture.childIssueId));
    const [agent] = await db.select().from(agents).where(eq(agents.id, fixture.agentId));
    const input: HeartbeatEnvironmentSelectionInput = {
      run,
      agent: agent!,
      task: {
        issueRef: child!, issueContext: child!, issueId: child!.id, context: { issueId: child!.id },
        executionProjectId: fixture.projectId, workspaceProjectContext: { hasWorkspace: true }, boundSourceWorkspace: null,
        hasSelectedWorkspaceSource: false, taskWorkspaceIntent: null, responsibleUserId: null, freshWorkspace: null,
      },
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        requestedExecutionWorkspaceMode: "isolated_workspace", isolatedWorkspacesEnabled: true,
        projectExecutionWorkspacePolicy: featureScopePolicy as HeartbeatEnvironmentSelectionInput["policy"]["projectExecutionWorkspacePolicy"],
        issueExecutionWorkspaceSettings: isolatedWorktreeSettings as HeartbeatEnvironmentSelectionInput["policy"]["issueExecutionWorkspaceSettings"],
      },
      config: { config: {}, sourceWorkspaceConfig: {}, issueAssigneeOverrides: null },
      services: {
        environmentsSvc: environmentService(db), executionWorkspacesSvc: executionWorkspaceService(db),
        instanceSettings: instanceSettingsService(db), findSharedWorkspaceHolder: async () => null,
        findExecutionWorkspaceHolder: findExecutionWorkspaceHolder(),
      },
    };
    return selectHeartbeatEnvironment(db, input);
  }

  it("environment selection defers a child run while a live run holds the feature worktree", async () => {
    const fixture = await seedFeature(featureScopePolicy);
    const holderRun = await startRun(fixture, fixture.rootIssueId);
    const childRun = await startRun(fixture, fixture.childIssueId);

    const selection = selectEnvironmentForChildRun(fixture, childRun);

    await expect(selection).rejects.toBeInstanceOf(WorkspaceBusyDeferral);
    await expect(selection).rejects.toMatchObject({
      executionWorkspaceId: fixture.workspaceId,
      holder: { runId: holderRun.id, issueId: fixture.rootIssueId },
    });
  });

  it("environment selection fails a child run closed while a stale run holds the feature worktree", async () => {
    const fixture = await seedFeature(featureScopePolicy);
    const holderRun = await startRun(fixture, fixture.rootIssueId);
    const longAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await db.update(heartbeatRuns).set({ createdAt: longAgo, startedAt: longAgo, lastOutputAt: longAgo })
      .where(eq(heartbeatRuns.id, holderRun.id));
    const childRun = await startRun(fixture, fixture.childIssueId);

    const selection = selectEnvironmentForChildRun(fixture, childRun);

    await expect(selection).rejects.toBeInstanceOf(ConfigurationIncompleteFailure);
    await expect(selection).rejects.toMatchObject({
      resultJson: {
        configurationIncomplete: {
          reason: "shared_realization_unsupported", issueId: fixture.childIssueId, holderRunId: holderRun.id, holderStale: true,
        },
      },
    });
  });

  it("environment selection proceeds for a child run when no other run holds the feature worktree", async () => {
    const fixture = await seedFeature(featureScopePolicy);
    const childRun = await startRun(fixture, fixture.childIssueId);

    const selection = await selectEnvironmentForChildRun(fixture, childRun);

    expect(selection.reusableExistingExecutionWorkspace?.id).toBe(fixture.workspaceId);
  });

  it("second run on a feature workspace is deferred with WorkspaceBusyDeferral", async () => {
    const fixture = await seedFeature(featureScopePolicy);
    const holderRun = await startRun(fixture, fixture.rootIssueId);
    const childRun = await startRun(fixture, fixture.childIssueId);

    const childDeferral = deferral(fixture, { issueId: fixture.childIssueId, executionWorkspaceId: fixture.workspaceId, run: childRun });

    await expect(childDeferral).rejects.toBeInstanceOf(WorkspaceBusyDeferral);
    await expect(childDeferral).rejects.toMatchObject({
      executionWorkspaceId: fixture.workspaceId,
      holder: { runId: holderRun.id, issueId: fixture.rootIssueId },
      deferralAttempt: 0,
    });
  });

  it("a bound child is still deferred while a holder runs after the feature worktree goes idle", async () => {
    const fixture = await seedFeature(featureScopePolicy);
    await db.update(executionWorkspaces).set({ status: "idle" }).where(eq(executionWorkspaces.id, fixture.workspaceId));
    const holderRun = await startRun(fixture, fixture.rootIssueId);
    const childRun = await startRun(fixture, fixture.childIssueId);

    await expect(deferral(fixture, { issueId: fixture.childIssueId, executionWorkspaceId: fixture.workspaceId, run: childRun }))
      .rejects.toMatchObject({ holder: { runId: holderRun.id, issueId: fixture.rootIssueId } });
  });

  it("the feature root waits while a child runs in its worktree", async () => {
    const fixture = await seedFeature(featureScopePolicy);
    const childRun = await startRun(fixture, fixture.childIssueId);
    const rootRun = await startRun(fixture, fixture.rootIssueId);

    await expect(deferral(fixture, { issueId: fixture.rootIssueId, executionWorkspaceId: fixture.workspaceId, run: rootRun }))
      .rejects.toMatchObject({ holder: { runId: childRun.id, issueId: fixture.childIssueId } });
  });

  it("a retry of the same task is not deferred by its own earlier run", async () => {
    const fixture = await seedFeature(featureScopePolicy);
    await startRun(fixture, fixture.childIssueId);
    const retryRun = await startRun(fixture, fixture.childIssueId);

    await expect(deferral(fixture, { issueId: fixture.childIssueId, executionWorkspaceId: fixture.workspaceId, run: retryRun }))
      .resolves.toBeUndefined();
  });

  it("a run on a task-scoped isolated workspace is never deferred", async () => {
    const fixture = await seedFeature(taskScopePolicy);
    await startRun(fixture, fixture.rootIssueId);
    const childRun = await startRun(fixture, fixture.childIssueId);

    await expect(deferral(fixture, { issueId: fixture.childIssueId, executionWorkspaceId: fixture.workspaceId, run: childRun }))
      .resolves.toBeUndefined();
  });

  it("a task bound to its own worktree in a feature-scoped project is never deferred", async () => {
    const fixture = await seedFeature(featureScopePolicy);
    const ownWorkspaceId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: ownWorkspaceId, companyId: fixture.companyId, projectId: fixture.projectId, sourceIssueId: fixture.childIssueId,
      mode: "isolated_workspace", strategyType: "git_worktree", name: "Own worktree", status: "active",
      providerType: "git_worktree", providerRef: `/tmp/${ownWorkspaceId}`,
    });
    await db.update(issues).set({ executionWorkspaceId: ownWorkspaceId }).where(eq(issues.id, fixture.childIssueId));
    await startRun(fixture, fixture.rootIssueId);
    const childRun = await startRun(fixture, fixture.childIssueId);

    await expect(deferral(fixture, { issueId: fixture.childIssueId, executionWorkspaceId: ownWorkspaceId, run: childRun }))
      .resolves.toBeUndefined();
  });

  it("deferral clears when the holder run ends", async () => {
    const fixture = await seedFeature(featureScopePolicy);
    const holderRun = await startRun(fixture, fixture.rootIssueId);
    const childRun = await startRun(fixture, fixture.childIssueId);
    await expect(deferral(fixture, { issueId: fixture.childIssueId, executionWorkspaceId: fixture.workspaceId, run: childRun }))
      .rejects.toBeInstanceOf(WorkspaceBusyDeferral);

    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, holderRun.id));

    await expect(deferral(fixture, { issueId: fixture.childIssueId, executionWorkspaceId: fixture.workspaceId, run: childRun }))
      .resolves.toBeUndefined();
  });

  it("a holder silent past the staleness cutoff fails the run closed instead of sharing the worktree", async () => {
    const fixture = await seedFeature(featureScopePolicy);
    const holderRun = await startRun(fixture, fixture.rootIssueId);
    const longAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await db.update(heartbeatRuns).set({ createdAt: longAgo, startedAt: longAgo, lastOutputAt: longAgo })
      .where(eq(heartbeatRuns.id, holderRun.id));
    const childRun = await startRun(fixture, fixture.childIssueId);

    const staleHolderOutcome = deferral(fixture, { issueId: fixture.childIssueId, executionWorkspaceId: fixture.workspaceId, run: childRun });

    await expect(staleHolderOutcome).rejects.toBeInstanceOf(ConfigurationIncompleteFailure);
    await expect(staleHolderOutcome).rejects.toMatchObject({
      resultJson: {
        configurationIncomplete: {
          reason: "shared_realization_unsupported", issueId: fixture.childIssueId, holderRunId: holderRun.id, holderStale: true,
        },
      },
    });
  });
});
