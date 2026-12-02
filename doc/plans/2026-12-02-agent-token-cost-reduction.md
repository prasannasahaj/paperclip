# Agent token cost reduction (Atlas company)

Status: draft for review. Nothing here is implemented.

## Why

Atlas spent about 165M cache-read, 9.6M fresh-input and 1.1M output tokens on 2026-12-01 across 152 runs. Paperclip records these runs as `subscription_included` with no price, so the dollar figure comes from the provider dashboard, not from `cost_events`.

Under standard Anthropic price ratios (assumed: cache write 1.25x input, cache read 0.1x, output 5x), fresh input is about 35% of cost, cache reads about 48% and output about 16%. Fresh input matters as much as cache reads.

## Evidence

Window is the last 14 days unless stated. Source: `cost_events`, `heartbeat_runs`, `agent_wakeup_requests`, `issues`.

| Finding | Number | Tag |
| --- | --- | --- |
| Four features carry most tokens (TAC-280, 344, 385, 252) | about 60% | Verified |
| QA Verifier share of tokens, 129 runs | 20%, 6-7M cache-read per long run | Verified |
| Tech Lead share of tokens, 241 runs | 22% | Verified |
| `Blocked:` issues opened by agents | 30, of which 28 routed to Tech Lead, 20 opened by QA Verifier | Verified |
| Dependency-style wakes that ran (7 days) | 204 runs, 184M cache-read; a 10 minute settle window merges 75 runs worth 73M, about 10% of the week | Verified |
| Reused-session wakes with no continuation delta (7 days) | about 140 of 290; fresh input 35K vs 70K per run for `issue_commented` | Verified |
| Typical full-bootstrap task prompt | 8-17K tokens | Verified |
| Three sampled Tech Lead runs with a 48K-token prompt | outliers carrying `planReviewContext` | Verified for those three runs only |
| `executionContinuation` stored twice in `context_snapshot` (about 183K chars each for Tech Lead) | storage bloat, not prompt size | Assumed, from one agent's report |

Blocked-issue causes: missing environment access about 14 (QA login, image tag, gateway read access, test data), QA verdict "Partial" needing a ruling 6, repo or environment readiness 3, MR hygiene 3, review verdict routing 2.

## Workstreams

### A. Shift left: agents get what they need before they start

Owned by the agent instruction bundle and `claude-workspace/context/agents/TECH-FLOW.md`, not Paperclip code.

1. Preflight gate before the QA lane starts. Build, deploy tag, login or stub recipe, test data and Docker readiness are checked once per feature and recorded on the parent. A missing item blocks creation of the QA task, not a QA run.
2. A "Partial" rubric in the story: which gaps QA may accept, rerun or send back without waking Tech Lead.
3. A role-scoped handoff brief on every child task: goal, acceptance criteria, environment, prior verdict, and the one decision the assignee owns. The next agent does not re-read the thread.
4. Tech Lead stops acting as a router for questions a rule can answer.

Success: `Blocked:` issues per feature falls by half within two weeks.

### B. Context reuse in the runner

1. Widen the continuation-delta allowlist in `server/src/services/native-runtime/native-continuation.ts` (lines 55-62). Today only `issue_commented`, `issue_children_completed`, case handoffs and external chat get a delta. Every other reason falls back to the full bootstrap on a reused session: `issue_reopened_via_comment`, `issue_blockers_resolved`, `issue_monitor_due`, `issue_execution_promoted`, `execution_changes_requested`, `issue_blocker_stalled`.
2. Find why 35 of 74 `issue_commented` reused-session runs still got no delta, and fix the guard that rejects them.
3. Stop storing `executionContinuation` twice in the run snapshot.

Success: share of reused-session runs with a delta rises from about 50% to above 90%; fresh input per resumed run falls toward 35K.

### C. Scope the context per role

1. Cap `completedActions`, thread messages and interaction outcomes in the continuation evidence to what the role needs. The three outlier Tech Lead runs carried 127K chars of it.
2. Give each role a declared context scope (for example QA: acceptance criteria, environment, last diff; Code Reviewer: MR and ACs) and render only that.
3. Use the company-managed `paperclip` skill only on roles that call the API; it is about 23K tokens.

Success: median task prompt per role stays under 10K tokens.

### D. Wake settle window

Hold system-generated dependency wakes (`issue_children_completed`, `issue_blockers_resolved`, `issue_blocker_stalled`, `issue_monitor_due`) for a short window per agent and issue, and merge arrivals into one wake. Do not hold comments from a person. Expected saving is at most 10% of the week; it adds delay to reactions, so the window is configurable per company, not hardcoded.

## Order

1. A1, A2 and a QA turn budget (drafts in `claude-workspace/outputs/2026-12-02-agent-orchestration-instruction-diffs.md`): biggest avoidable runs, no Paperclip code. One QA run made 74 tool calls at about 100K context each.
2. C, then D.
3. B1 and B2 last: the resumed runs without a delta account for about 4% of cost at most (about 2% for the two safe reasons), and the change touches an authorization-sensitive path.

## Measurement

Re-run per feature: runs, fresh input and cache-read tokens, `Blocked:` issues, share of reused-session runs with a delta. Compare against the TAC-280, 344, 385 and 252 baselines above. Cost-weight with the ratios in "Why" until real pricing is recorded.

## Open

- Whether the 50 optional tool schemas (about 15.6K tokens) load on demand is unverified.
- Where cache-read volume per run comes from is not yet split between turn count and accumulated session context; a per-turn trace of one long QA run would settle it.
