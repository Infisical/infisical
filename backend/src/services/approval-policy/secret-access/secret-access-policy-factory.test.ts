import type { TNewGrantPrivilege } from "@app/domains/platform/access-control/ce/module";
import type {
  TApprovalGrantView,
  TApprovalPolicyView,
  TApprovalReads,
  TApprovalRequestView
} from "@app/domains/platform/approvals/ce/module";
import { ApprovalNotificationEvent } from "@app/domains/platform/approvals/ce/module";
import { SecretAccessRequestEvent } from "@app/ee/services/access-approval-request/access-approval-request-events";

import { secretAccessApprovalGlobalResourceFactory } from "./secret-access-policy-factory";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const TX = { executionPromise: Promise.resolve() } as never;

const approvedRequest = {
  id: "request-1",
  projectId: "project-1",
  requesterId: "user-1",
  requestData: {
    version: 1,
    requestData: {
      permissions: [["read", "secrets", { environment: "dev", secretPath: { $glob: "/app" } }]],
      isTemporary: true,
      temporaryRange: "1h"
    }
  }
} as unknown as TApprovalRequestView;

const requestedPermissions = [["read", "secrets", { environment: "dev", secretPath: { $glob: "/app" } }]];

const permanentRequestData = {
  permissions: requestedPermissions,
  isTemporary: false,
  temporaryRange: null
};

const permanentRequest = {
  ...approvedRequest,
  requestData: { version: 1, requestData: permanentRequestData }
} as unknown as TApprovalRequestView;

const issuedGrant = {
  id: "grant-1",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  expiresAt: new Date("2026-01-01T01:00:00Z")
} as unknown as TApprovalGrantView;

const buildResource = ({ isRequesterProjectMember = true }: { isRequesterProjectMember?: boolean } = {}) => {
  const isUserProjectMember = vi.fn().mockResolvedValue(isRequesterProjectMember);
  const lockUserProjectMemberships = vi.fn().mockResolvedValue(isRequesterProjectMember);
  const createGrantPrivilege = vi.fn().mockResolvedValue({ id: "privilege-1" });
  const membershipWithin = vi.fn().mockReturnValue({ lockUserProjectMemberships });
  const privilegeWithin = vi.fn().mockReturnValue({ createGrantPrivilege });

  const resource = secretAccessApprovalGlobalResourceFactory({
    membershipDAL: { isUserProjectMember },
    membershipService: { within: membershipWithin },
    privilegeService: { within: privilegeWithin }
  } as never);

  return {
    resource,
    isUserProjectMember,
    lockUserProjectMemberships,
    createGrantPrivilege,
    membershipWithin,
    privilegeWithin
  };
};

describe("secretAccessApprovalGlobalResource messages.event", () => {
  const request = {
    id: "req-1",
    organizationId: "org-1",
    projectId: "proj-1",
    policyId: "policy-1",
    currentStep: 2
  } as TApprovalRequestView;

  test.each([
    [ApprovalNotificationEvent.Requested, SecretAccessRequestEvent.Requested],
    [ApprovalNotificationEvent.Approved, SecretAccessRequestEvent.Approved],
    [ApprovalNotificationEvent.Rejected, SecretAccessRequestEvent.Denied],
    [ApprovalNotificationEvent.Bypassed, SecretAccessRequestEvent.Bypassed]
  ])("emits a %s request as the policy's %s alert event, naming the current step", (event, expected) => {
    const { resource } = buildResource();

    expect(resource.messages.event({ event, request })).toMatchObject({
      type: expected,
      data: {
        orgId: "org-1",
        projectId: "proj-1",
        resourceType: "secret.access-policy",
        resourceId: "policy-1",
        targetIds: ["req-1"],
        stepNumber: 2
      }
    });
  });

  test("emits nothing for an event alerts don't cover or a request whose policy is gone", () => {
    const { resource } = buildResource();

    expect(resource.messages.event({ event: ApprovalNotificationEvent.ApprovedActionFailed, request })).toBeNull();
    expect(
      resource.messages.event({ event: ApprovalNotificationEvent.Requested, request: { ...request, policyId: null } })
    ).toBeNull();
  });

  test("announces each later step of a request", () => {
    expect(buildResource().resource.messages.announceEachStep).toBe(true);
  });
});

describe("secretAccessApprovalGlobalResource outcome.prepare", () => {
  test("returns the grant for a requester who is still a member of the project", async () => {
    const { resource, isUserProjectMember } = buildResource();

    const spec = await resource.outcome.prepare(approvedRequest);

    expect(isUserProjectMember).toHaveBeenCalledWith({ projectId: "project-1", userId: "user-1" });
    expect(spec.attributes).toEqual(approvedRequest.requestData.requestData);
    expect(spec.expiresAt).toBeInstanceOf(Date);
  });

  test("should expire the grant of a temporary request after its range", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-01T10:00:00.000Z"));
    try {
      const { resource } = buildResource();

      const spec = await resource.outcome.prepare(approvedRequest);

      expect(spec.expiresAt).toEqual(new Date("2026-03-01T11:00:00.000Z"));
    } finally {
      vi.useRealTimers();
    }
  });

  test("should leave the grant of a permanent request without an expiry", async () => {
    const { resource } = buildResource();

    const spec = await resource.outcome.prepare(permanentRequest);

    expect(spec).toEqual({ attributes: permanentRequestData, expiresAt: null });
  });

  test("refuses a requester who is no longer a member of the project", async () => {
    const { resource } = buildResource({ isRequesterProjectMember: false });

    await expect(resource.outcome.prepare(approvedRequest)).rejects.toThrow(
      "The user who created this access request is no longer a member of this project, so access cannot be granted."
    );
  });

  test("refuses a request whose requester was deleted", async () => {
    const { resource } = buildResource();

    await expect(resource.outcome.prepare({ ...approvedRequest, requesterId: null })).rejects.toThrow(
      "The user who created this access request no longer exists"
    );
  });
});

describe("secretAccessApprovalGlobalResource outcome.applyInTransaction", () => {
  test("locks the requester's memberships and writes the privilege, both in the approval's transaction", async () => {
    const { resource, lockUserProjectMemberships, createGrantPrivilege, membershipWithin, privilegeWithin } =
      buildResource();

    await resource.outcome.applyInTransaction(TX, { request: approvedRequest, grant: issuedGrant });

    expect(membershipWithin).toHaveBeenCalledWith(TX);
    expect(privilegeWithin).toHaveBeenCalledWith(TX);
    expect(lockUserProjectMemberships).toHaveBeenCalledWith({ projectId: "project-1", userId: "user-1" });
    expect(lockUserProjectMemberships.mock.invocationCallOrder[0]).toBeLessThan(
      createGrantPrivilege.mock.invocationCallOrder[0]
    );
    const [written] = createGrantPrivilege.mock.calls[0] as [TNewGrantPrivilege];
    expect(written).toMatchObject({
      projectId: "project-1",
      userId: "user-1",
      grantId: "grant-1",
      packedRules: requestedPermissions,
      window: { range: "1h", startsAt: issuedGrant.createdAt, endsAt: issuedGrant.expiresAt }
    });
    expect(written.name).toMatch(/^requested-privilege-/);
  });

  test("should write a permanent privilege for a permanent request", async () => {
    const { resource, createGrantPrivilege } = buildResource();

    await resource.outcome.applyInTransaction(TX, {
      request: permanentRequest,
      grant: { ...issuedGrant, expiresAt: null }
    });

    expect(createGrantPrivilege).toHaveBeenCalledWith(
      expect.objectContaining({ grantId: "grant-1", packedRules: requestedPermissions, window: null })
    );
  });

  test("refuses, so the approval rolls back, when the requester is no longer a member of the project", async () => {
    const { resource, createGrantPrivilege } = buildResource({ isRequesterProjectMember: false });

    await expect(
      resource.outcome.applyInTransaction(TX, { request: approvedRequest, grant: issuedGrant })
    ).rejects.toThrow("no longer a member of this project");
    expect(createGrantPrivilege).not.toHaveBeenCalled();
  });

  test("refuses when the requester was deleted", async () => {
    const { resource, createGrantPrivilege } = buildResource();

    await expect(
      resource.outcome.applyInTransaction(TX, {
        request: { ...approvedRequest, requesterId: null } as unknown as TApprovalRequestView,
        grant: issuedGrant
      })
    ).rejects.toThrow("no longer exists");
    expect(createGrantPrivilege).not.toHaveBeenCalled();
  });
});

describe("secretAccessApprovalGlobalResource policy.match", () => {
  const policy = (id: string, createdAt: string) =>
    ({ id, createdAt: new Date(createdAt), steps: [], bypassers: [] }) as unknown as TApprovalPolicyView;

  test("matches only policies attached to the environment, most specific path first", async () => {
    const { resource } = buildResource();
    const policies = [policy("p-root", "2026-01-01"), policy("p-app", "2026-01-02"), policy("p-other", "2026-01-03")];
    const listPolicies = vi.fn().mockResolvedValue(policies);
    const listSecretEnvironments = vi.fn().mockResolvedValue([
      { policyId: "p-root", envId: "env-1", secretPath: "/**" },
      { policyId: "p-app", envId: "env-1", secretPath: "/app/**" }
    ]);
    const reads = { listPolicies, listSecretEnvironments } as unknown as TApprovalReads;

    const match = await resource.policy.match(reads, "project-1", {
      envId: "env-1",
      secretPath: "/app/db",
      permissions: [],
      isTemporary: false
    });

    expect(listPolicies).toHaveBeenCalledWith({ type: "secret-access", projectId: "project-1" });
    expect(listSecretEnvironments).toHaveBeenCalledWith({ envId: "env-1", policyIds: ["p-root", "p-app", "p-other"] });
    expect(match).toBe(policies[1]);
  });

  test("returns null when no policy is attached to the environment", async () => {
    const { resource } = buildResource();
    const reads = {
      listPolicies: vi.fn().mockResolvedValue([policy("p-root", "2026-01-01")]),
      listSecretEnvironments: vi.fn().mockResolvedValue([])
    } as never;

    await expect(
      resource.policy.match(reads, "project-1", {
        envId: "env-1",
        secretPath: "/",
        permissions: [],
        isTemporary: false
      })
    ).resolves.toBeNull();
  });
});

describe("secretAccessApprovalGlobalResource outcome.matches", () => {
  const permissions = [["read", "secrets", { environment: "dev", secretPath: { $glob: "/app" } }]];
  const inputs = { envId: "env-1", secretPath: "/app", permissions, isTemporary: false };
  const payload = { permissions, isTemporary: false, temporaryRange: null };

  test("should match a grant that covers the same access", () => {
    expect(buildResource().resource.outcome.matches(payload, inputs)).toBe(true);
  });

  test("should not match a grant for different access", () => {
    expect(buildResource().resource.outcome.matches(payload, { ...inputs, isTemporary: true })).toBe(false);
  });
});
