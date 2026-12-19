import { AUDIT_LOGS } from "@app/lib/api-docs";

import { AuditLogMatchCount } from "./audit-log-match-count";

describe("AuditLogMatchCount.fromMatched", () => {
  test("should keep an exact count below the cap", () => {
    // Action
    const count = AuditLogMatchCount.fromMatched(105);

    // Assert
    expect(count.toJSON()).toEqual({ count: 105, truncated: false });
  });

  test("should keep an exact count at the cap", () => {
    // Action
    const count = AuditLogMatchCount.fromMatched(AuditLogMatchCount.CAP);

    // Assert
    expect(count.toJSON()).toEqual({ count: AuditLogMatchCount.CAP, truncated: false });
  });

  test("should cap a count one past the limit and say it was cut", () => {
    // Action
    const count = AuditLogMatchCount.fromMatched(AuditLogMatchCount.READ_LIMIT);

    // Assert
    expect(count.toJSON()).toEqual({ count: AuditLogMatchCount.CAP, truncated: true });
  });
});

describe("AuditLogMatchCount.CAP", () => {
  test("should be the cap the API docs describe", () => {
    // Assert
    expect(AUDIT_LOGS.COUNT.count).toContain(AuditLogMatchCount.CAP.toLocaleString("en-US"));
  });
});
