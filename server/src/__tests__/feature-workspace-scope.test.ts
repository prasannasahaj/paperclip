import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  executionWorkspaces,
  heartbeatRuns,
  instanceSettings,
  issueRelations,
  issues,
  projectWorkspaces,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { instanceSettingsService } from "../services/instance-settings.ts";
import { issueService } from "../services/issues.ts";
import {
  bindFeatureWorkspace,
  executionWorkspaceService,
  releaseAncestorWorkspaceBinding,
} from "../services/execution-workspaces.ts";
import { resolveFeatureWorkspaceRoot } from "../services/task-workspace-lineage.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const featureScopePolicy = { enabled: true, taskWorkspaceScope: "feature" };

describeEmbeddedPostgres("feature-scoped task workspaces", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-feature-workspace-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueRelations);
    await db.update(executionWorkspaces).set({ sourceIssueId: null });
    await db.update(issues).set({ parentId: null, privacyParentIssueId: null, executionRunId: null });
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedFeatureRoot(policy: Record<string, unknown> = featureScopePolicy) {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const rootIssueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `F${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db.insert(projects).values({
      id: projectId, companyId, name: "Feature project", status: "in_progress", executionWorkspacePolicy: policy,
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId, companyId, projectId, name: "Primary workspace", isPrimary: true, sharedWorkspaceKey: "workspace-key",
    });
    await db.insert(issues).values({
      id: rootIssueId, companyId, projectId, projectWorkspaceId, title: "Feature root", status: "in_progress", priority: "medium",
      executionWorkspaceSettings: { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree", baseRef: "origin/main" } },
    });
    return { companyId, projectId, projectWorkspaceId, rootIssueId };
  }

  async function realizeRootWorkspace(
    fixture: Awaited<ReturnType<typeof seedFeatureRoot>>,
    overrides: Partial<typeof executionWorkspaces.$inferInsert> = {},
  ) {
    const workspaceId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: workspaceId, companyId: fixture.companyId, projectId: fixture.projectId, projectWorkspaceId: fixture.projectWorkspaceId,
      sourceIssueId: fixture.rootIssueId, mode: "isolated_workspace", strategyType: "git_worktree", name: "Feature worktree",
      status: "active", branchName: "feature-root", providerType: "git_worktree", providerRef: `/tmp/${workspaceId}`,
      ...overrides,
    });
    await db.update(issues).set({ executionWorkspaceId: workspaceId, executionWorkspacePreference: "reuse_existing" })
      .where(eq(issues.id, fixture.rootIssueId));
    return workspaceId;
  }

  async function readIssue(id: string) {
    const [row] = await db.select().from(issues).where(eq(issues.id, id));
    return row!;
  }

  it("feature scope: a child created after the root realized its workspace binds to it", async () => {
    const fixture = await seedFeatureRoot();
    const rootWorkspaceId = await realizeRootWorkspace(fixture);
    const child = await issueService(db).create(fixture.companyId, { parentId: fixture.rootIssueId, title: "Child" });
    const root = await readIssue(fixture.rootIssueId);
    expect(child.executionWorkspaceId).toBe(root.executionWorkspaceId);
    expect(child.executionWorkspaceId).toBe(rootWorkspaceId);
    expect(child.executionWorkspacePreference).toBe("reuse_existing");
  });

  it("feature scope: createChild binds the child to the root's workspace", async () => {
    const fixture = await seedFeatureRoot();
    const rootWorkspaceId = await realizeRootWorkspace(fixture);
    const { issue: child } = await issueService(db).createChild(fixture.rootIssueId, {
      title: "Child", status: "todo", priority: "medium",
    } as Parameters<ReturnType<typeof issueService>["createChild"]>[1]);
    expect(child.executionWorkspaceId).toBe(rootWorkspaceId);
    expect(child.executionWorkspacePreference).toBe("reuse_existing");
  });

  it("feature scope: a grandchild binds to the root's workspace, not the child's", async () => {
    const fixture = await seedFeatureRoot();
    const rootWorkspaceId = await realizeRootWorkspace(fixture);
    const child = await issueService(db).create(fixture.companyId, { parentId: fixture.rootIssueId, title: "Child" });
    const childWorkspaceId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: childWorkspaceId, companyId: fixture.companyId, projectId: fixture.projectId, projectWorkspaceId: fixture.projectWorkspaceId,
      sourceIssueId: child.id, mode: "isolated_workspace", strategyType: "git_worktree", name: "Child worktree",
      status: "active", providerType: "git_worktree", providerRef: `/tmp/${childWorkspaceId}`,
    });
    await db.update(issues).set({ executionWorkspaceId: childWorkspaceId }).where(eq(issues.id, child.id));

    const grandchild = await issueService(db).create(fixture.companyId, {
      parentId: child.id, parentDepthPolicy: "allow_nested", title: "Grandchild",
    });
    expect(grandchild.parentId).toBe(child.id);
    expect(grandchild.executionWorkspaceId).toBe(rootWorkspaceId);
    expect(await resolveFeatureWorkspaceRoot(db, { companyId: fixture.companyId, issueId: grandchild.id })).toEqual({
      rootIssueId: fixture.rootIssueId, executionWorkspaceId: rootWorkspaceId,
    });
  });

  it("feature scope: a child created before the root has a workspace binds on bindFeatureWorkspace once the root realizes one", async () => {
    const fixture = await seedFeatureRoot();
    const child = await issueService(db).create(fixture.companyId, { parentId: fixture.rootIssueId, title: "Early child" });
    expect(child.executionWorkspaceId).toBeNull();

    const rootWorkspaceId = await realizeRootWorkspace(fixture);
    const before = await readIssue(child.id);
    const bound = await db.transaction(tx => bindFeatureWorkspace(tx, { companyId: fixture.companyId, issueId: child.id }));

    expect(bound).toBe(true);
    const after = await readIssue(child.id);
    expect(after.executionWorkspaceId).toBe(rootWorkspaceId);
    expect(after.executionWorkspacePreference).toBe("reuse_existing");
    expect(after.workspaceBindingRevision).toBe(before.workspaceBindingRevision + 1);
    expect(await db.transaction(tx => bindFeatureWorkspace(tx, { companyId: fixture.companyId, issueId: child.id }))).toBe(false);
    expect(await db.transaction(tx => bindFeatureWorkspace(tx, { companyId: fixture.companyId, issueId: fixture.rootIssueId }))).toBe(false);
  });

  it("feature scope: the admission wrapper binds an unbound child to the root's workspace", async () => {
    const fixture = await seedFeatureRoot();
    const child = await issueService(db).create(fixture.companyId, { parentId: fixture.rootIssueId, title: "Early child" });
    const rootWorkspaceId = await realizeRootWorkspace(fixture);
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId, companyId: fixture.companyId, name: "Coder", role: "engineer", status: "active",
      adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId, companyId: fixture.companyId, agentId, invocationSource: "assignment", triggerDetail: "system",
      status: "running", startedAt: new Date(), contextSnapshot: { issueId: child.id },
    });

    expect(await executionWorkspaceService(db).releaseAncestorWorkspaceBindingAtAdmission({
      companyId: fixture.companyId, issueId: child.id, runId,
    })).toBe(true);
    expect((await readIssue(child.id)).executionWorkspaceId).toBe(rootWorkspaceId);
    expect(await executionWorkspaceService(db).releaseAncestorWorkspaceBindingAtAdmission({
      companyId: fixture.companyId, issueId: child.id, runId,
    })).toBe(false);
    expect((await readIssue(child.id)).executionWorkspaceId).toBe(rootWorkspaceId);
  });

  it("feature scope: releaseAncestorWorkspaceBinding leaves a feature-bound child alone", async () => {
    const fixture = await seedFeatureRoot();
    const rootWorkspaceId = await realizeRootWorkspace(fixture);
    const child = await issueService(db).create(fixture.companyId, { parentId: fixture.rootIssueId, title: "Child" });
    expect(await db.transaction(tx => releaseAncestorWorkspaceBinding(tx, {
      companyId: fixture.companyId, issueId: child.id,
    }))).toBe(false);
    expect((await readIssue(child.id)).executionWorkspaceId).toBe(rootWorkspaceId);
  });

  it("feature scope: a bound child keeps the root's worktree after that worktree goes idle", async () => {
    const fixture = await seedFeatureRoot();
    const rootWorkspaceId = await realizeRootWorkspace(fixture);
    const child = await issueService(db).create(fixture.companyId, { parentId: fixture.rootIssueId, title: "Child" });
    await db.update(executionWorkspaces).set({ status: "idle" }).where(eq(executionWorkspaces.id, rootWorkspaceId));

    expect(await db.transaction(tx => releaseAncestorWorkspaceBinding(tx, {
      companyId: fixture.companyId, issueId: child.id,
    }))).toBe(false);
    expect((await readIssue(child.id)).executionWorkspaceId).toBe(rootWorkspaceId);
  });

  it.each(["archived", "cleanup_failed"] as const)("feature scope: a child bound to a %s root worktree is released", async (closedStatus) => {
    const fixture = await seedFeatureRoot();
    const rootWorkspaceId = await realizeRootWorkspace(fixture);
    const child = await issueService(db).create(fixture.companyId, { parentId: fixture.rootIssueId, title: "Child" });
    await db.update(executionWorkspaces).set({ status: closedStatus, closedAt: new Date() })
      .where(eq(executionWorkspaces.id, rootWorkspaceId));

    expect(await db.transaction(tx => releaseAncestorWorkspaceBinding(tx, {
      companyId: fixture.companyId, issueId: child.id,
    }))).toBe(true);
    expect((await readIssue(child.id)).executionWorkspaceId).toBeNull();
  });

  it("feature scope: an unbound child does not bind to an idle root worktree", async () => {
    const fixture = await seedFeatureRoot();
    const child = await issueService(db).create(fixture.companyId, { parentId: fixture.rootIssueId, title: "Early child" });
    await realizeRootWorkspace(fixture, { status: "idle" });

    expect(await db.transaction(tx => bindFeatureWorkspace(tx, { companyId: fixture.companyId, issueId: child.id }))).toBe(false);
    expect((await readIssue(child.id)).executionWorkspaceId).toBeNull();
  });

  it("feature scope: an explicit root workspace id on a new child is kept", async () => {
    const fixture = await seedFeatureRoot();
    const rootWorkspaceId = await realizeRootWorkspace(fixture);
    const child = await issueService(db).create(fixture.companyId, {
      parentId: fixture.rootIssueId,
      projectId: fixture.projectId,
      executionWorkspaceId: rootWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      title: "Explicit child",
    });
    expect(child.executionWorkspaceId).toBe(rootWorkspaceId);
  });

  it("feature scope: a child in a different project keeps its own workspace", async () => {
    const fixture = await seedFeatureRoot();
    await realizeRootWorkspace(fixture);
    const otherProjectId = randomUUID();
    await db.insert(projects).values({
      id: otherProjectId, companyId: fixture.companyId, name: "Other project", status: "in_progress",
      executionWorkspacePolicy: featureScopePolicy,
    });
    const child = await issueService(db).create(fixture.companyId, {
      parentId: fixture.rootIssueId, projectId: otherProjectId, title: "Cross-project child",
    });
    expect(child.projectId).toBe(otherProjectId);
    expect(child.executionWorkspaceId).toBeNull();
    expect(await db.transaction(tx => bindFeatureWorkspace(tx, { companyId: fixture.companyId, issueId: child.id }))).toBe(false);
  });

  it.each([
    ["cloud sandbox", { providerType: "cloud_sandbox" }],
    ["plugin", { providerType: "plugin" }],
    ["remote", { metadata: { remoteWorkspace: { kind: "unparsed" } } }],
    ["shared", { mode: "shared_workspace" }],
    ["archived", { status: "archived" }],
  ] as const)("feature scope: a %s root workspace is not shared", async (_label, overrides) => {
    const fixture = await seedFeatureRoot();
    await realizeRootWorkspace(fixture, overrides as Partial<typeof executionWorkspaces.$inferInsert>);
    const child = await issueService(db).create(fixture.companyId, { parentId: fixture.rootIssueId, title: "Child" });
    expect(child.executionWorkspaceId).toBeNull();
    expect(await db.transaction(tx => bindFeatureWorkspace(tx, { companyId: fixture.companyId, issueId: child.id }))).toBe(false);
  });

  it("task scope: behaviour unchanged", async () => {
    const fixture = await seedFeatureRoot({ enabled: true });
    await realizeRootWorkspace(fixture);
    const child = await issueService(db).create(fixture.companyId, { parentId: fixture.rootIssueId, title: "Child" });
    expect(child.executionWorkspaceId).toBeNull();
    expect(child.executionWorkspacePreference).not.toBe("reuse_existing");
    expect(await db.transaction(tx => bindFeatureWorkspace(tx, { companyId: fixture.companyId, issueId: child.id }))).toBe(false);
  });
});
