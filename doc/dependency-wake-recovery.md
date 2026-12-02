# Dependency wakes and deliberate stops

A task can remain blocked after all recorded dependencies finish. Its assignee
may be waiting for an external action. Blocking its own task does not request
another dependency wake. The periodic recovery sweep preserves this decision,
including native status decisions attributed to the assignee's bound run.

Title, monitor, and other unrelated edits do not change this wait. A later
assignment, status, or blocker-set update permits reconciliation again. A blocker
that completes or finishes workspace export after the wait also permits a wake.
The export must name the blocker issue. An export from the waiting task or an
unattributed operation in the same shared workspace does not remove its wait.
Normal readiness, duplicate-wake, interaction, pause, and execution gates still
apply. A board transition into blocked keeps the existing recovery behavior.

A dependency completion can arrive while the assignee answers a question about
the blocked task. Its saved wake waits behind that turn. Deferred-receipt recovery
reconstructs these dependency wakes after the turn and its cleanup finish, even
when they contain no comment or interaction response. It uses the existing
release and dispatch checks; task cancellation, agent pause, and pending cleanup
still prevent execution.

Cancelling a run or pausing its agent suppresses immediate stranded-work recovery.
A queued user message remains a separate continuation request. The release path
still preserves independently authorized deferred input; stopping the old run
does not discard that input or grant permission to replay its old tools.

## Settle window for dependency wakes

When several children of one parent finish within minutes of each other, each
completion queues its own `issue_children_completed` wake, and the assignee
pays for a full run per completion. Set `PAPERCLIP_DEPENDENCY_WAKE_SETTLE_MS` to
hold `issue_children_completed` and `issue_blockers_resolved` wakes for that long
after the first completion. When the window ends, one run starts and every
queued dependency wake for the same agent and issue is coalesced into it.

The window is off by default (unset, `0`, or a non-number) and is capped at 30
minutes. Other wake reasons, including comments and assignments, are never held.
A held wake keeps its `queued` receipt, and the deferred-receipt worker registers
the window end as its deadline, so no polling is involved. Deployments choose the
value; Core does not set one.
