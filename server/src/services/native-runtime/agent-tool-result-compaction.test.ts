import { describe, expect, it } from "vitest";
import { compactApiSearchForAgent, compactTaskReadForAgent } from "./agent-tool-result-compaction.js";
import { searchRunnerApi } from "./runner-api-catalog.js";

const project = { id: "p1", name: "Atlas Build", codebase: { localFolder: "/repo" }, goals: [{ id: "g1", title: "Build Atlas" }] };
const goal = { id: "g1", title: "Build Atlas", description: "Long goal text" };

describe("compactTaskReadForAgent", () => {
  it("drops null fields at every depth and keeps empty lists, false, zero and empty strings", () => {
    const result = compactTaskReadForAgent({ apiOperationId: "GET /api/issues/{id}", data: {
      id: "i1", activeRecoveryAction: null, blockedBy: [], blocks: [], executionPolicy: {}, isDraft: false, retryCount: 0, notes: "",
      currentExecutionWorkspace: { cwd: "/wt", closedAt: null, config: { teardownCommand: null } },
    } });
    expect(result).toEqual({ apiOperationId: "GET /api/issues/{id}", data: {
      id: "i1", blockedBy: [], blocks: [], executionPolicy: {}, isDraft: false, retryCount: 0, notes: "",
      currentExecutionWorkspace: { cwd: "/wt", config: {} },
    } });
  });

  it("removes the project and goal an ancestor shares with the task and keeps their ids", () => {
    const result = compactTaskReadForAgent({ data: { id: "i2", projectId: "p1", project, goalId: "g1", goal, ancestors: [
      { id: "a1", title: "Parent", description: "Parent story", projectId: "p1", project, goalId: "g1", goal },
    ] } }) as { data: { ancestors: Record<string, unknown>[] } };
    expect(result.data.ancestors[0]).toEqual({ id: "a1", title: "Parent", description: "Parent story", projectId: "p1", goalId: "g1" });
  });

  it("keeps an ancestor's project and goal when they differ from the task's", () => {
    const otherGoal = { id: "g2", title: "Tactics" };
    const result = compactTaskReadForAgent({ data: { id: "i3", projectId: null, goalId: "g1", goal, ancestors: [
      { id: "a1", projectId: "p1", project, goalId: "g2", goal: otherGoal },
    ] } }) as { data: { ancestors: Record<string, unknown>[] } };
    expect(result.data.ancestors[0]).toEqual({ id: "a1", projectId: "p1", project, goalId: "g2", goal: otherGoal });
  });

  it("returns a non-object task read unchanged", () => {
    expect(compactTaskReadForAgent({ data: "not json" })).toEqual({ data: "not json" });
    expect(compactTaskReadForAgent(null)).toBeNull();
  });
});

describe("compactApiSearchForAgent", () => {
  it("replaces response schemas with their status codes and keeps what an agent needs to call the route", () => {
    const search = searchRunnerApi({ query: "POST /api/companies/{companyId}/decision-model/triage" });
    const compact = compactApiSearchForAgent(search);
    const [full] = search.results;
    const [operation] = compact.results;
    expect(operation).not.toHaveProperty("responses");
    expect(operation.responseStatuses).toEqual(Object.keys(full!.responses as object));
    for (const field of ["operationId", "method", "path", "summary", "description", "parameters", "requestBody", "authorization", "allowedModes", "dedicatedTools"] as const) {
      expect(operation[field]).toEqual(full![field]);
    }
    expect(compact.total).toBe(search.total);
    expect(compact.nextCursor).toBe(search.nextCursor);
  });

  it("states the shared restriction and guidance once instead of on every operation", () => {
    const compact = compactApiSearchForAgent(searchRunnerApi({ query: "list issue comments", limit: 5 }));
    expect(compact.results.length).toBeGreaterThan(1);
    for (const operation of compact.results) {
      expect(operation).not.toHaveProperty("runnerRestrictions");
      expect(operation).not.toHaveProperty("dedicatedToolGuidance");
    }
    expect(compact.guidance).toContain("Active run and assignment must remain authorized.");
    expect(compact.guidance).toContain("Prefer an available dedicated tool for its supported fields.");
  });

  it("keeps an operation's restriction and guidance when they are specific to it", () => {
    const confirmation = compactApiSearchForAgent(searchRunnerApi({ query: "POST /api/issues/{id}/interactions/{interactionId}/resolve-from-comment" })).results[0]!;
    expect(confirmation.runnerRestrictions?.join(" ")).toContain("conversational confirmation");
    const hire = compactApiSearchForAgent(searchRunnerApi({ query: "POST /api/companies/{companyId}/agent-hires" })).results[0]!;
    expect(hire.dedicatedToolGuidance).toContain("inherits the caller's native runtime");
  });

  it("is materially smaller than the full search result", () => {
    const search = searchRunnerApi({ query: "list issue comments", limit: 5 });
    expect(JSON.stringify(compactApiSearchForAgent(search)).length).toBeLessThan(JSON.stringify(search).length * 0.8);
  });
});
