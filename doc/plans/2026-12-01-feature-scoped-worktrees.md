# Feature-Scoped Worktrees Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A project can opt in to one git worktree per feature (the whole task tree under a top-level task) instead of one per task, and that worktree is removed once the feature's merge request is merged.

**Architecture:** A project execution-workspace policy field `taskWorkspaceScope` (`"task"` default, `"feature"`) decides whether a descendant binds to its root task's execution workspace. Concurrent runs on a shared feature workspace are deferred (existing `WorkspaceBusyDeferral` retry ladder), never run side by side. The terminal reaper accepts a `merged` pull-request work product as merge evidence for any git host, so GitLab merges close the worktree.

**Tech Stack:** TypeScript, Drizzle, Express, Vitest with embedded Postgres (`getEmbeddedPostgresTestSupport`).

**Spec:** Conversation decisions of 2026-12-01 (TAC-385 worktree review). Background: `7fd98682ca` (#19860) made "a subtask never shares an ancestor's workspace" the only behaviour because a parent and child writing one folder lost files and cancelled each other with `workspace_busy`. This plan reverses that for opted-in projects only.

## Global Constraints

- Default behaviour unchanged: `taskWorkspaceScope` absent or `"task"` keeps #19860 semantics and its tests (`server/src/__tests__/subtask-workspace-independence.test.ts`) green.
- Core hardcodes no project or host policy (AGENTS.md rule 5): the Atlas project turns the field on through its project policy, not through code.
- Contracts stay in sync across `packages/shared`, `server`, `ui` (AGENTS.md rule 2). No schema migration: the policy is stored in existing project JSON.
- Mutations stay company-scoped and activity-logged. No code comments (user rule): names carry the explanation.
- Only workspaces with `strategy_type = git_worktree` and `mode = isolated_workspace` are shared. Sandbox, remote and plugin workspaces keep one workspace per task.

## Review Focus

- Child created before the root's workspace is realized: it must bind at its first run, not get its own worktree.
- Two agents wake on the same feature workspace: the second run is deferred and retried, never cancelled as failed and never run concurrently.
- A `merged` work product exists but the worktree is dirty or HEAD is not on the remote: the worktree is kept.
- Root task still `in_review` when the MR merges: worktree is still removed, and an open child that reopens work gets the existing restore-point reopen path.
- Cross-project child of a feature root: gets its own project's workspace, never the root's.

---

### Task 1: `taskWorkspaceScope` policy field

**Files:**
- Modify: `packages/shared/src/types/workspace-runtime.ts` (add to `ProjectExecutionWorkspacePolicy`), `packages/shared/src/validators/` (project policy schema, same file that validates `sharedWorkspaceConcurrency`)
- Modify: `server/src/services/execution-workspace-policy.ts` (`parseProjectExecutionWorkspacePolicy`, line ~111)
- Modify: UI project workspace policy form (the component that edits `sharedWorkspaceConcurrency`; add a two-option select)
- Test: `server/src/__tests__/execution-workspace-policy.test.ts` (extend, or create if absent)

**Interfaces:**
- Produces: `type TaskWorkspaceScope = "task" | "feature"`; `ProjectExecutionWorkspacePolicy.taskWorkspaceScope?: TaskWorkspaceScope`; `export function resolveTaskWorkspaceScope(policy: ProjectExecutionWorkspacePolicy | null): TaskWorkspaceScope` in `execution-workspace-policy.ts` (returns `"task"` for null, disabled or unknown values).

- [ ] **Step 1: Write failing tests** `parses taskWorkspaceScope feature`, `ignores unknown taskWorkspaceScope values`, `resolveTaskWorkspaceScope defaults to task when policy is null or disabled`.
- [ ] **Step 2: Run** `pnpm vitest run server/src/__tests__/execution-workspace-policy.test.ts`; expect the new tests FAIL.
- [ ] **Step 3: Implement** the type, validator and parser entries and `resolveTaskWorkspaceScope`; add the UI select labelled "Workspace per: Task / Feature".
- [ ] **Step 4: Run** the same command; expect PASS. Run `pnpm -r typecheck` via `node scripts/typecheck-low-memory.mjs` for the three packages touched.
- [ ] **Step 5: Commit** `feat(workspaces): add taskWorkspaceScope project policy field`

### Task 2: Bind descendants to the feature root's workspace

**Files:**
- Modify: `server/src/services/task-workspace-lineage.ts`
- Modify: `server/src/services/issues.ts` (`create`, around lines 10890-10990: skip the ancestor backstop for feature scope and set the binding)
- Modify: `server/src/services/execution-workspaces.ts` (`bindsRelativesExecutionWorkspace` caller `releaseAncestorWorkspaceBinding` ~1552 and the admission wrapper ~1818)
- Test: `server/src/__tests__/feature-workspace-scope.test.ts` (new; copy the embedded-Postgres setup from `subtask-workspace-independence.test.ts`)

**Interfaces:**
- Produces: `export async function resolveFeatureWorkspaceRoot(db: LineageReader, input: { companyId: string; issueId: string }): Promise<{ rootIssueId: string; executionWorkspaceId: string | null }>` (walks `parentId` to the top-level task; uses `loadParentChain` from `issue-hierarchy.ts`).
- Produces: `export async function bindFeatureWorkspace(tx: DbTransaction, input: { companyId: string; issueId: string }): Promise<boolean>` in `execution-workspaces.ts`. Binds `issues.executionWorkspaceId` to the root's workspace and sets preference `reuse_existing` only when: project policy scope is `"feature"`, the task shares the root's `projectId`, the root workspace is an active `git_worktree` isolated workspace, and the task is not the root. Returns whether it bound. Bumps `workspaceBindingRevision` as `releaseAncestorWorkspaceBinding` does.
- Changes: `releaseAncestorWorkspaceBinding` and the `create` backstop return early (do not release or clear) when `resolveTaskWorkspaceScope` is `"feature"` for the task's project.

- [ ] **Step 1: Write failing tests**
  - `feature scope: a child created after the root realized its workspace binds to it` (assert `child.executionWorkspaceId === root.executionWorkspaceId`, preference `reuse_existing`)
  - `feature scope: a grandchild binds to the root's workspace, not the child's`
  - `feature scope: a child created before the root has a workspace binds on bindFeatureWorkspace once the root realizes one`
  - `feature scope: a child in a different project keeps its own workspace`
  - `feature scope: a sandbox or plugin root workspace is not shared`
  - `task scope: behaviour unchanged` (existing independence tests stay green untouched)
- [ ] **Step 2: Run** `pnpm vitest run server/src/__tests__/feature-workspace-scope.test.ts server/src/__tests__/subtask-workspace-independence.test.ts`; expect new tests FAIL.
- [ ] **Step 3: Implement** `resolveFeatureWorkspaceRoot`, `bindFeatureWorkspace`; call `bindFeatureWorkspace` at the end of `create` for tasks with a parent and from the admission wrapper before a run realizes a fresh workspace; add the feature-scope early returns.
- [ ] **Step 4: Run** both test files; expect PASS.
- [ ] **Step 5: Commit** `feat(workspaces): bind a feature's tasks to the root task's worktree`

### Task 3: Defer concurrent runs on a shared feature workspace

**Files:**
- Modify: `server/src/services/heartbeat/environment-selection.ts` (holder check at ~440-520)
- Test: `server/src/__tests__/feature-workspace-concurrency.test.ts` (new; follow the existing `WorkspaceBusyDeferral` tests' harness, find them with `grep -rl WorkspaceBusyDeferral server/src/__tests__`)

**Interfaces:**
- Consumes: `findSharedWorkspaceHolder` shape (project-workspace based) from the same file.
- Produces: `findExecutionWorkspaceHolder(input: { companyId: string; executionWorkspaceId: string; excludeIssueId: string; excludeRunId: string }): Promise<WorkspaceHolder | null>` returning the same holder shape; a feature-bound run (`issue.executionWorkspaceId` set and scope `"feature"`) throws `WorkspaceBusyDeferral` whenever a holder exists, for every environment driver including local and ssh.

- [ ] **Step 1: Write failing tests** `second run on a feature workspace is deferred with WorkspaceBusyDeferral`, `a run on a task-scoped isolated workspace is never deferred`, `deferral clears when the holder run ends`.
- [ ] **Step 2: Run** `pnpm vitest run server/src/__tests__/feature-workspace-concurrency.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** `findExecutionWorkspaceHolder` and the unconditional deferral branch for feature-bound runs, placed before the shared-workspace branch.
- [ ] **Step 4: Run** the new file plus existing `WorkspaceBusyDeferral` tests; expect PASS.
- [ ] **Step 5: Commit** `feat(workspaces): defer concurrent runs on a shared feature worktree`

### Task 4: Merged work product closes the feature worktree

**Files:**
- Modify: `server/src/services/execution-workspaces.ts` (`assessDelivery` ~2239, reaper decision ~4290, source-issue notification)
- Modify: `server/src/services/work-products.ts` (`update`/`create`, lines ~345-456: notify the workspace's source issue, not only the work product's issue)
- Test: `server/src/__tests__/execution-workspace-merged-work-product.test.ts` (new)

**Interfaces:**
- Consumes: `isGitWorkspaceExpirationEligible` (`git-workspace-expiration.ts:168`) for "the remote can reproduce this worktree exactly".
- Produces: delivery state `merged_via_work_product`, returned by `assessDelivery` when a `pull_request` work product with `status = 'merged'` exists for the workspace and the worktree is clean and its HEAD is reproducible from the remote. The work product is found through `issue_work_products.executionWorkspaceId = workspace.id` or `issueId` in the workspace's issue tree. Under `taskWorkspaceScope = "feature"` this state satisfies the reaper without `subtreeTerminal`; the cooldown anchor is the work product's `updatedAt`. Open runs, reopen-pending and the existing cooldown still block removal.

- [ ] **Step 1: Write failing tests** `merged work product on a GitLab remote archives a clean reproducible worktree while the root is in_review`, `dirty worktree is kept as local_data`, `unpushed HEAD is kept as unmerged`, `open run blocks removal`, `task scope still requires a terminal tree`, `updating a child's merged work product sweeps the workspace's source issue`.
- [ ] **Step 2: Run** the new test file; expect FAIL.
- [ ] **Step 3: Implement** the work product lookup, the `merged_via_work_product` state, the feature-scope relaxation of the terminal-tree gate, and the source-issue notification.
- [ ] **Step 4: Run** the new file plus `pnpm vitest run server/src/__tests__ -t "execution-workspace"`; expect PASS.
- [ ] **Step 5: Commit** `feat(workspaces): remove a feature worktree once its merge request is merged`

### Task 5: Docs and skill text

**Files:**
- Modify: `doc/recoverable-disk-cleanup.md` (terminal reaper section: merged work product evidence, feature scope), `doc/workspace-repositories.md` (new "Feature-scoped worktrees" section), `.claude/skills/paperclip/SKILL.md` (the "Subtasks get their own workspace" rule and the "Every subtask gets its own workspace" sentence: add "unless the project's `taskWorkspaceScope` is `feature`")
- Test: none; run `node scripts/check-maps.mjs` and the skill drift check noted in project memory (`skill-md-edits-capability-drift`): the inventory check already fails at HEAD, so only confirm no new failure.

- [ ] **Step 1: Edit the three files.**
- [ ] **Step 2: Run** `node scripts/check-maps.mjs`; expect no new failures.
- [ ] **Step 3: Commit** `docs(workspaces): document feature-scoped worktrees and merge-triggered cleanup`

### Task 6: Verify and hand off

- [ ] **Step 1: Run** `pnpm verify`; if it exits 2 (broader verification needed) or is blocked by the lockfile drift in project memory, run the five new and two existing test files with `pnpm vitest run` and report the gap.
- [ ] **Step 2: Fill the PR template** (`.github/PULL_REQUEST_TEMPLATE.md`, all sections including Model Used). Commit on `development`; push to the `fork` remote per project memory.
- [ ] **Step 3: Handoff note (not code):** after merge, set `taskWorkspaceScope: "feature"` on the Atlas project's execution workspace policy through the project settings UI. Existing active worktrees from TAC-385 are untouched; they clear through the merged work product path or manual archive.
