import { linkedRecordLockKey } from "./approvals-locks";

describe("linkedRecordLockKey", () => {
  // Pods of the previous release lock the same records during a deploy, so the key must not change.
  it("should build the key earlier releases lock an auto-approval record under", () => {
    expect(
      linkedRecordLockKey("policy-1", { connectionId: "connection-1", subject: "jira-ticket", stableId: "10001" })
    ).toBe("auto-approval:policy-1:connection-1:jira-ticket:10001");
  });
});
