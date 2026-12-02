import { describe, expect, it } from "vitest";
import {
  DEPENDENCY_WAKE_SETTLE_ENV_VAR,
  DEPENDENCY_WAKE_SETTLE_MAX_MS,
  dependencyWakeSettleDueAt,
  isDependencyWakeSettling,
  readDependencyWakeSettleMs,
} from "./dependency-wake-settle.js";

const requestedAt = new Date("2026-12-02T10:00:00.000Z");

describe("readDependencyWakeSettleMs", () => {
  it.each([
    [undefined, 0],
    ["", 0],
    ["abc", 0],
    ["-5", 0],
    ["0", 0],
    ["120000", 120_000],
    ["1500.9", 1500],
    [String(DEPENDENCY_WAKE_SETTLE_MAX_MS * 4), DEPENDENCY_WAKE_SETTLE_MAX_MS],
  ])("reads %j as %i ms", (raw, expected) => {
    expect(readDependencyWakeSettleMs({ [DEPENDENCY_WAKE_SETTLE_ENV_VAR]: raw })).toBe(expected);
  });
});

describe("dependencyWakeSettleDueAt", () => {
  it("is the request time plus the window for a queued children-completed wake", () => {
    expect(dependencyWakeSettleDueAt({ reason: "issue_children_completed", status: "queued", requestedAt }, 60_000))
      .toBe(requestedAt.getTime() + 60_000);
  });

  it("is the request time plus the window for a queued blockers-resolved wake", () => {
    expect(dependencyWakeSettleDueAt({ reason: "issue_blockers_resolved", status: "queued", requestedAt }, 60_000))
      .toBe(requestedAt.getTime() + 60_000);
  });

  it.each(["issue_commented", "issue_assigned", "issue_monitor_due", "issue_blocker_stalled", null])(
    "never holds the %s wake",
    (reason) => {
      expect(dependencyWakeSettleDueAt({ reason, status: "queued", requestedAt }, 60_000)).toBeNull();
    },
  );

  it("never holds a claimed intent", () => {
    expect(dependencyWakeSettleDueAt({ reason: "issue_children_completed", status: "claimed", requestedAt }, 60_000))
      .toBeNull();
  });

  it("is off when the window is zero", () => {
    expect(dependencyWakeSettleDueAt({ reason: "issue_children_completed", status: "queued", requestedAt }, 0))
      .toBeNull();
  });
});

describe("isDependencyWakeSettling", () => {
  const candidate = { reason: "issue_children_completed", status: "queued", requestedAt };

  it("holds the wake before the window ends", () => {
    expect(isDependencyWakeSettling(candidate, 60_000, requestedAt.getTime() + 59_999)).toBe(true);
  });

  it("releases the wake when the window ends", () => {
    expect(isDependencyWakeSettling(candidate, 60_000, requestedAt.getTime() + 60_000)).toBe(false);
  });
});
