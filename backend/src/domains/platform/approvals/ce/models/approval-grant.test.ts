import { RuleViolationError } from "@app/domains/lib/errors";

import { ApprovalGrant } from "./approval-grant";
import { BypassReason } from "./bypass-reason";
import { ApprovalRequestGrantStatus } from "./enums";

const NOW = new Date("2026-12-17T10:00:00Z");
const EXPIRY = new Date("2026-12-17T11:00:00Z");

const request = {
  id: "request-1",
  projectId: "project-1",
  type: "pam-access",
  requester: { userId: "user-1", machineIdentityId: null }
};

describe("ApprovalGrant", () => {
  test("should issue an active grant to the request's requester", () => {
    const grant = ApprovalGrant.issue({ attributes: { accountId: "a" }, expiresAt: EXPIRY }, request, null, NOW);

    expect(grant.toJSON()).toMatchObject({
      requestId: "request-1",
      type: "pam-access",
      status: ApprovalRequestGrantStatus.Active,
      granteeUserId: "user-1",
      granteeMachineIdentityId: null,
      isBreakGlass: false,
      bypassReason: null,
      createdAt: NOW
    });
    expect(grant.isHeldBy({ id: "user-1", isMachineIdentity: false })).toBe(true);
  });

  test("should mark a grant issued by a bypass with its reason", () => {
    const grant = ApprovalGrant.issue(
      { attributes: {}, expiresAt: null },
      request,
      BypassReason.parse("incident 42 in progress"),
      NOW
    );

    expect(grant.isBreakGlass).toBe(true);
    expect(grant.bypassReason).toBe("incident 42 in progress");
  });

  test("should read as expired past its expiry while the row still says active", () => {
    const grant = ApprovalGrant.issue({ attributes: {}, expiresAt: EXPIRY }, request, null, NOW);

    expect(grant.isActive(EXPIRY)).toBe(true);
    expect(grant.effectiveStatus(new Date(EXPIRY.getTime() + 1))).toBe(ApprovalRequestGrantStatus.Expired);
    expect(grant.status).toBe(ApprovalRequestGrantStatus.Active);
  });

  test("should revoke an active grant once", () => {
    const grant = ApprovalGrant.issue({ attributes: {}, expiresAt: null }, request, null, NOW);

    grant.revoke("admin", "left the team", NOW);

    expect(grant.toJSON()).toMatchObject({
      status: ApprovalRequestGrantStatus.Revoked,
      revokedAt: NOW,
      revokedByUserId: "admin",
      revocationReason: "left the team"
    });
    expect(() => grant.revoke("admin", null, NOW)).toThrow(RuleViolationError);
    expect(() => grant.revoke("admin", null, NOW)).toThrow("Grant is not active");
  });
});
