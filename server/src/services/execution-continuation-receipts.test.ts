import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { continuationApiResult } from "./execution-continuation.js";

const companyId = randomUUID();
const createIssue = "POST /api/companies/{companyId}/issues";

function createdIssueReceipt(description: string) {
  return {
    ok: true, status: 201, operationId: createIssue, contentType: "application/json", retryAfter: null,
    data: { id: randomUUID(), companyId, identifier: "TAC-428", title: "Build step 07", status: "todo",
      parentId: randomUUID(), description, blockedBy: [], labels: [] },
  };
}

describe("continuationApiResult", () => {
  it("replaces a large created issue with a reference that keeps its identity", () => {
    const receipt = createdIssueReceipt("brief ".repeat(2_000));
    const projected = continuationApiResult(createIssue, receipt, companyId) as typeof receipt;
    expect(projected.data).toMatchObject({ id: receipt.data.id, identifier: "TAC-428", title: "Build step 07",
      status: "todo", contentOmitted: true });
    expect(projected.data).not.toHaveProperty("description");
    expect(JSON.stringify(projected).length).toBeLessThan(1_000);
  });

  it("keeps a small created issue whole", () => {
    const receipt = createdIssueReceipt("short brief");
    expect(continuationApiResult(createIssue, receipt, companyId)).toEqual(receipt);
  });

  it("keeps a created issue from another company whole", () => {
    const receipt = createdIssueReceipt("brief ".repeat(2_000));
    expect(continuationApiResult(createIssue, receipt, randomUUID())).toEqual(receipt);
  });
});
