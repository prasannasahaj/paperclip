import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, issueRelations, issues } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { agentOwnsUnresolvedBlockingIssue } from "./blocker-owner-handoff.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("agentOwnsUnresolvedBlockingIssue", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("blocker-owner-handoff-");
    db = createDb(temporary.connectionString);
  });
  afterAll(async () => { await temporary?.cleanup(); });

  async function fixture() {
    const companyId = randomUUID(), leadId = randomUUID(), qaId = randomUUID();
    const parentId = randomUUID(), childId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Handoff", issuePrefix: `H${companyId.slice(0, 7)}` });
    await db.insert(agents).values([
      { id: leadId, companyId, name: "Lead", adapterType: "paperclip_runner", status: "active" },
      { id: qaId, companyId, name: "QA", adapterType: "paperclip_runner", status: "active" },
    ]);
    await db.insert(issues).values([
      { id: parentId, companyId, title: "Parent", status: "in_progress", assigneeAgentId: leadId },
      { id: childId, companyId, title: "QA check", status: "todo", assigneeAgentId: qaId },
    ]);
    await db.insert(issueRelations).values({ companyId, issueId: childId, relatedIssueId: parentId, type: "blocks" });
    return { companyId, leadId, qaId, parentId, childId };
  }

  it("is true for the assignee of an unresolved blocking issue", async () => {
    const { companyId, qaId, parentId } = await fixture();
    expect(await agentOwnsUnresolvedBlockingIssue(db, { companyId, issueId: parentId, agentId: qaId })).toBe(true);
  });

  it("is false once the blocking issue is done", async () => {
    const { companyId, qaId, parentId, childId } = await fixture();
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, childId));
    expect(await agentOwnsUnresolvedBlockingIssue(db, { companyId, issueId: parentId, agentId: qaId })).toBe(false);
  });

  it("is false for an agent that owns none of the blocking issues", async () => {
    const { companyId, leadId, parentId } = await fixture();
    expect(await agentOwnsUnresolvedBlockingIssue(db, { companyId, issueId: parentId, agentId: leadId })).toBe(false);
  });
});
