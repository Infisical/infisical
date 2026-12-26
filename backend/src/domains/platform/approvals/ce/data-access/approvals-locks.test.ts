import { linkedRecordLockKey } from "./approvals-locks";

describe("linkedRecordLockKey", () => {
  it("should build the key earlier releases lock an auto-approval record under", () => {
    expect(
      linkedRecordLockKey("policy-1", { connectionId: "connection-1", subject: "jira-ticket", stableId: "10001" })
    ).toBe("auto-approval:policy-1:connection-1:jira-ticket:10001");
  });
});
