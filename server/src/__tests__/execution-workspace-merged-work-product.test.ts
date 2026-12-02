import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  executionWorkspaces,
  heartbeatRuns,
  issueWorkProducts,
  issues,
  projects,
  subscribeDatabaseWork,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY,
  EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY,
  executionWorkspaceService,
} from "../services/execution-workspaces.ts";
import { workProductService } from "../services/work-products.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";

const execFileAsync = promisify(execFile);
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const featureScopePolicy = { enabled: true, taskWorkspaceScope: "feature" };
const taskScopePolicy = { enabled: true, taskWorkspaceScope: "task" };
const FEATURE_BRANCH = "feature-merge-request";
const DAY_MS = 24 * 60 * 60 * 1000;
const SEEDED_AT = new Date("2020-01-01T00:00:00Z");

async function git(cwd: string, args: string[]) {
  const output = await execFileAsync("git", ["-C", cwd, ...args], { cwd });
  return output.stdout.trim();
}

describeEmbeddedPostgres("a merged work product closes a feature worktree", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempDirs = new Set<string>();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-merged-work-product-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueWorkProducts);
    await db.update(executionWorkspaces).set({ sourceIssueId: null });
    await db.update(issues).set({ parentId: null, checkoutRunId: null, executionWorkspaceId: null });
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(executionWorkspaces);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
    for (const dir of tempDirs) await fs.rm(dir, { recursive: true, force: true });
    tempDirs.clear();
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function createGitLabStyleRemote() {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-merged-work-product-"));
    tempDirs.add(scratch);
    const remote = path.join(scratch, "origin.git");
    const clone = path.join(scratch, "clone");
    const worktreePath = path.join(scratch, "feature-worktree");
    await execFileAsync("git", ["init", "--bare", remote]);
    await execFileAsync("git", ["clone", remote, clone]);
    await git(clone, ["config", "user.name", "Paperclip Test"]);
    await git(clone, ["config", "user.email", "test@paperclip.local"]);
    await fs.writeFile(path.join(clone, "README.md"), "# Feature repo\n", "utf8");
    await git(clone, ["add", "README.md"]);
    await git(clone, ["commit", "-m", "Initial commit"]);
    await git(clone, ["branch", "-M", "main"]);
    await git(clone, ["push", "origin", "main"]);
    await git(clone, ["branch", FEATURE_BRANCH]);
    await git(clone, ["worktree", "add", worktreePath, FEATURE_BRANCH]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "feature\n", "utf8");
    await git(worktreePath, ["add", "feature.txt"]);
    await git(worktreePath, ["commit", "-m", "Feature change"]);
    return { remote, worktreePath };
  }

  async function publishAsMergedMergeRequest(worktreePath: string) {
    const headSha = await git(worktreePath, ["rev-parse", "HEAD"]);
    await git(worktreePath, ["push", "origin", `${headSha}:refs/merge-requests/7/head`]);
  }

  async function seedFeatureWorkspace(options: {
    policy?: Record<string, unknown>;
    published?: boolean;
    childStatus?: "done" | "in_progress";
  } = {}) {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const workspaceId = randomUUID();
    const rootIssueId = randomUUID();
    const childIssueId = randomUUID();
    const { remote, worktreePath } = await createGitLabStyleRemote();
    if (options.published !== false) await publishAsMergedMergeRequest(worktreePath);
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `M${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId, companyId, name: "Feature project", status: "in_progress",
      executionWorkspacePolicy: options.policy ?? featureScopePolicy,
    });
    await db.insert(executionWorkspaces).values({
      id: workspaceId, companyId, projectId, mode: "isolated_workspace", strategyType: "git_worktree",
      name: "Feature worktree", status: "active", cwd: worktreePath, providerRef: worktreePath,
      providerType: "git_worktree", repoUrl: remote, baseRef: "main", branchName: FEATURE_BRANCH,
    });
    await db.insert(issues).values({
      id: rootIssueId, companyId, projectId, title: "Feature root", status: "in_review", priority: "medium",
      executionWorkspaceId: workspaceId, updatedAt: SEEDED_AT,
    });
    await db.insert(issues).values({
      id: childIssueId, companyId, projectId, parentId: rootIssueId, title: "Feature child",
      status: options.childStatus ?? "done", priority: "medium", executionWorkspaceId: workspaceId,
      completedAt: options.childStatus === "in_progress" ? null : SEEDED_AT, updatedAt: SEEDED_AT,
    });
    await db.update(executionWorkspaces)
      .set({ sourceIssueId: rootIssueId, updatedAt: new Date("2020-01-01T00:00:00Z") })
      .where(eq(executionWorkspaces.id, workspaceId));
    return { companyId, projectId, workspaceId, rootIssueId, childIssueId, worktreePath };
  }

  async function recordMergedMergeRequest(
    fixture: Awaited<ReturnType<typeof seedFeatureWorkspace>>,
    options: { issueId?: string; executionWorkspaceId?: string | null; updatedAt?: Date } = {},
  ) {
    const [row] = await db.insert(issueWorkProducts).values({
      companyId: fixture.companyId,
      issueId: options.issueId ?? fixture.rootIssueId,
      executionWorkspaceId: options.executionWorkspaceId === undefined ? fixture.workspaceId : options.executionWorkspaceId,
      type: "pull_request",
      provider: "gitlab",
      title: "Feature merge request",
      url: "https://gitlab.com/talon/atlas/-/merge_requests/7",
      status: "merged",
      updatedAt: options.updatedAt ?? new Date("2020-01-01T00:00:00Z"),
    }).returning();
    return row!;
  }

  async function workspaceStatus(workspaceId: string) {
    const [row] = await db.select({ status: executionWorkspaces.status }).from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, workspaceId));
    return row?.status ?? null;
  }

  async function worktreeExists(worktreePath: string) {
    return fs.access(worktreePath).then(() => true, () => false);
  }

  function reaper(options: { cooldownDays?: number; now?: () => Date } = {}) {
    return executionWorkspaceService(db, {
      workspaceReaperCooldownDays: options.cooldownDays ?? 0,
      now: options.now,
    });
  }

  it("merged work product on a GitLab remote archives a clean reproducible worktree while the root is in_review", async () => {
    const fixture = await seedFeatureWorkspace();
    await recordMergedMergeRequest(fixture, { issueId: fixture.childIssueId, executionWorkspaceId: null });

    expect(await reaper().sweepTerminalWorkspaces()).toMatchObject({ archived: 1 });

    expect(await workspaceStatus(fixture.workspaceId)).toBe("archived");
    expect(await worktreeExists(fixture.worktreePath)).toBe(false);
    const [archivedActivity] = await db.select().from(activityLog)
      .where(eq(activityLog.action, "execution_workspace.issue_terminal_archived"));
    expect(archivedActivity?.details).toMatchObject({
      deliveryState: "merged_via_work_product", cleanupReason: "issue_terminal", trigger: "merged_work_product",
    });
  }, 30_000);

  it("dirty worktree is kept as local_data", async () => {
    const fixture = await seedFeatureWorkspace();
    await recordMergedMergeRequest(fixture);
    await fs.writeFile(path.join(fixture.worktreePath, "uncommitted.txt"), "work in progress\n", "utf8");

    expect(await reaper().sweepTerminalWorkspaces()).toMatchObject({ archived: 0, skippedUndelivered: 1 });

    expect(await workspaceStatus(fixture.workspaceId)).toBe("active");
    expect(await fs.readFile(path.join(fixture.worktreePath, "uncommitted.txt"), "utf8")).toBe("work in progress\n");
  }, 30_000);

  it("unpushed HEAD is kept as unmerged", async () => {
    const fixture = await seedFeatureWorkspace({ published: false });
    await recordMergedMergeRequest(fixture);

    expect(await reaper().sweepTerminalWorkspaces()).toMatchObject({ archived: 0, skippedUndelivered: 1 });

    expect(await workspaceStatus(fixture.workspaceId)).toBe("active");
    expect(await worktreeExists(fixture.worktreePath)).toBe(true);
  }, 30_000);

  it("a falsely recorded merge never deletes a commit that exists only in the worktree", async () => {
    const fixture = await seedFeatureWorkspace();
    await recordMergedMergeRequest(fixture);
    await fs.writeFile(path.join(fixture.worktreePath, "local-only.txt"), "local\n", "utf8");
    await git(fixture.worktreePath, ["add", "local-only.txt"]);
    await git(fixture.worktreePath, ["commit", "-m", "Local only commit"]);
    const localHead = await git(fixture.worktreePath, ["rev-parse", "HEAD"]);

    expect(await reaper().sweepTerminalWorkspaces()).toMatchObject({ archived: 0, skippedUndelivered: 1 });

    expect(await workspaceStatus(fixture.workspaceId)).toBe("active");
    expect(await git(fixture.worktreePath, ["rev-parse", "HEAD"])).toBe(localHead);
  }, 30_000);

  it("open run blocks removal", async () => {
    const fixture = await seedFeatureWorkspace();
    await recordMergedMergeRequest(fixture);
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(agents).values({
      id: agentId, companyId: fixture.companyId, name: "Coder", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(heartbeatRuns).values({ id: runId, companyId: fixture.companyId, agentId, status: "running" });
    await db.update(issues).set({ checkoutRunId: runId }).where(eq(issues.id, fixture.rootIssueId));

    expect(await reaper().sweepTerminalWorkspaces()).toMatchObject({ archived: 0, skippedActiveRun: 1 });

    expect(await workspaceStatus(fixture.workspaceId)).toBe("active");
    expect(await worktreeExists(fixture.worktreePath)).toBe(true);
  }, 30_000);

  it("cooldown is anchored on the merged work product's updatedAt", async () => {
    const nowMs = Date.UTC(2026, 5, 1);
    const fixture = await seedFeatureWorkspace();
    await recordMergedMergeRequest(fixture, { updatedAt: new Date(nowMs - DAY_MS / 2) });

    expect(await reaper({ cooldownDays: 1, now: () => new Date(nowMs) }).sweepTerminalWorkspaces())
      .toMatchObject({ archived: 0, skippedCooldown: 1 });
    expect(await workspaceStatus(fixture.workspaceId)).toBe("active");

    expect(await reaper({ cooldownDays: 1, now: () => new Date(nowMs + DAY_MS) }).sweepTerminalWorkspaces())
      .toMatchObject({ archived: 1 });
    expect(await workspaceStatus(fixture.workspaceId)).toBe("archived");
  }, 30_000);

  it("a bound non-source child in_progress keeps the worktree", async () => {
    const fixture = await seedFeatureWorkspace({ childStatus: "in_progress" });
    await recordMergedMergeRequest(fixture);

    expect(await reaper().sweepTerminalWorkspaces()).toMatchObject({ archived: 0, skippedNonTerminalTree: 1 });

    expect(await workspaceStatus(fixture.workspaceId)).toBe("active");
    expect(await worktreeExists(fixture.worktreePath)).toBe(true);
  }, 30_000);

  it("the worktree is removed once the bound child is done while the root stays in_review", async () => {
    const fixture = await seedFeatureWorkspace({ childStatus: "in_progress" });
    await recordMergedMergeRequest(fixture);
    expect(await reaper().sweepTerminalWorkspaces()).toMatchObject({ archived: 0 });

    await db.update(issues).set({ status: "done", completedAt: SEEDED_AT }).where(eq(issues.id, fixture.childIssueId));

    expect(await reaper().sweepTerminalWorkspaces()).toMatchObject({ archived: 1 });
    expect(await workspaceStatus(fixture.workspaceId)).toBe("archived");
    expect(await worktreeExists(fixture.worktreePath)).toBe(false);
  }, 30_000);

  it("a bound child that is done does not block removal", async () => {
    const fixture = await seedFeatureWorkspace({ childStatus: "done" });
    await recordMergedMergeRequest(fixture);

    expect(await reaper().sweepTerminalWorkspaces()).toMatchObject({ archived: 1 });

    expect(await workspaceStatus(fixture.workspaceId)).toBe("archived");
  }, 30_000);

  it("activity after the merge restarts the cooldown", async () => {
    const nowMs = Date.UTC(2026, 5, 1);
    const fixture = await seedFeatureWorkspace();
    await recordMergedMergeRequest(fixture, { updatedAt: new Date(nowMs - 10 * DAY_MS) });
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId, companyId: fixture.companyId, name: "Coder", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    const runFinishedAt = new Date(nowMs - DAY_MS / 2);
    await db.insert(heartbeatRuns).values({
      id: randomUUID(), companyId: fixture.companyId, agentId, issueId: fixture.childIssueId, status: "succeeded",
      createdAt: runFinishedAt, startedAt: runFinishedAt, finishedAt: runFinishedAt,
    });

    expect(await reaper({ cooldownDays: 1, now: () => new Date(nowMs) }).sweepTerminalWorkspaces())
      .toMatchObject({ archived: 0, skippedCooldown: 1 });
    expect(await workspaceStatus(fixture.workspaceId)).toBe("active");

    expect(await reaper({ cooldownDays: 1, now: () => new Date(nowMs + DAY_MS) }).sweepTerminalWorkspaces())
      .toMatchObject({ archived: 1 });
  }, 30_000);

  it("a reopen-pending worktree is not removed because a merged work product exists", async () => {
    const fixture = await seedFeatureWorkspace();
    await recordMergedMergeRequest(fixture);
    await db.update(executionWorkspaces).set({
      metadata: {
        [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
        [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: new Date().toISOString(),
      },
      updatedAt: SEEDED_AT,
    }).where(eq(executionWorkspaces.id, fixture.workspaceId));

    expect(await reaper().sweepTerminalWorkspaces()).toMatchObject({ archived: 0 });

    expect(await workspaceStatus(fixture.workspaceId)).toBe("active");
    expect(await worktreeExists(fixture.worktreePath)).toBe(true);
  }, 30_000);

  it("task scope still requires a terminal tree", async () => {
    const fixture = await seedFeatureWorkspace({ policy: taskScopePolicy });
    await recordMergedMergeRequest(fixture);

    expect(await reaper().sweepTerminalWorkspaces()).toMatchObject({ archived: 0, skippedNonTerminalTree: 1 });

    expect(await workspaceStatus(fixture.workspaceId)).toBe("active");
    expect(await worktreeExists(fixture.worktreePath)).toBe(true);
  }, 30_000);

  it("updating a child's merged work product sweeps the workspace's source issue", async () => {
    const fixture = await seedFeatureWorkspace();
    const product = await recordMergedMergeRequest(fixture, { issueId: fixture.childIssueId });
    await db.update(issueWorkProducts).set({ status: "open" }).where(eq(issueWorkProducts.id, product.id));
    const hints: string[] = [];
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.terminalWorkspaces, (event, values) => {
      if (event === "settled") hints.push(...values ?? []);
    });
    try {
      await workProductService(db).update(product.id, { status: "merged" });
      expect(hints).toEqual(expect.arrayContaining([`issue:${fixture.rootIssueId}`]));
    } finally { unsubscribe(); }
  }, 30_000);
});
