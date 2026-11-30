import type { RunnerApiOperation } from "./runner-api-catalog.js";
import { STANDARD_DEDICATED_TOOL_GUIDANCE, STANDARD_RUNNER_RESTRICTIONS } from "./runner-api-catalog.js";

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withoutNullFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNullFields);
  if (!isObject(value)) return value;
  const kept: JsonObject = {};
  for (const [key, field] of Object.entries(value)) {
    if (field !== null && field !== undefined) kept[key] = withoutNullFields(field);
  }
  return kept;
}

function withoutAncestorRepeats(task: JsonObject): JsonObject {
  if (!Array.isArray(task.ancestors)) return task;
  const ancestors = task.ancestors.map((ancestor) => {
    if (!isObject(ancestor)) return ancestor;
    const { project, goal, ...rest } = ancestor;
    const sharesProject = ancestor.projectId != null && ancestor.projectId === task.projectId;
    const sharesGoal = ancestor.goalId != null && ancestor.goalId === task.goalId;
    return { ...rest, ...(sharesProject ? {} : { project }), ...(sharesGoal ? {} : { goal }) };
  });
  return { ...task, ancestors };
}

export function compactTaskReadForAgent(result: unknown): unknown {
  if (!isObject(result) || !isObject(result.data)) return result;
  return { ...result, data: withoutNullFields(withoutAncestorRepeats(result.data)) };
}

type AgentApiOperation = Omit<RunnerApiOperation, "responses"> & { responseStatuses: string[] };

function hasStandardRestrictions(restrictions: string[] | undefined) {
  return restrictions?.length === STANDARD_RUNNER_RESTRICTIONS.length
    && restrictions.every((restriction, index) => restriction === STANDARD_RUNNER_RESTRICTIONS[index]);
}

function compactOperation(operation: RunnerApiOperation): AgentApiOperation {
  const { responses, runnerRestrictions, dedicatedToolGuidance, ...rest } = operation;
  return {
    ...rest,
    responseStatuses: isObject(responses) ? Object.keys(responses) : [],
    ...(hasStandardRestrictions(runnerRestrictions) ? {} : { runnerRestrictions }),
    ...(dedicatedToolGuidance === STANDARD_DEDICATED_TOOL_GUIDANCE ? {} : { dedicatedToolGuidance }),
  } as AgentApiOperation;
}

export function compactApiSearchForAgent<T extends { results: RunnerApiOperation[]; guidance: string }>(search: T) {
  const sharedRules = [...STANDARD_RUNNER_RESTRICTIONS, STANDARD_DEDICATED_TOOL_GUIDANCE].join(" ");
  return {
    ...search,
    results: search.results.map(compactOperation),
    guidance: `${search.guidance} Unless an operation lists its own runnerRestrictions or dedicatedToolGuidance: ${sharedRules}`,
  };
}
