import { TemporaryPermissionMode } from "@app/db/schemas";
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

const buildResource = ({
  isRequesterProjectMember = true,
  existingPrivilege,
  privilegeGrantIds = [],
  isGrantActive = true
}: {
  isRequesterProjectMember?: boolean;
  existingPrivilege?: { id: string };
  privilegeGrantIds?: string[];
  isGrantActive?: boolean;
} = {}) => {
  const lockActiveGrant = vi.fn().mockResolvedValue(isGrantActive ? issuedGrant : null);
  const isUserProjectMember = vi.fn().mockResolvedValue(isRequesterProjectMember);
  const lockUserProjectMemberships = vi.fn().mockResolvedValue(isRequesterProjectMember);
  const createPrivilege = vi.fn().mockResolvedValue({ id: "privilege-1" });
  const findPrivilege = vi.fn().mockResolvedValue(existingPrivilege);
  const findPrivileges = vi
    .fn()
    .mockResolvedValue(privilegeGrantIds.map((grantId) => ({ id: `p-${grantId}`, grantId })));

  const resource = secretAccessApprovalGlobalResourceFactory({
    additionalPrivilegeDAL: { create: createPrivilege, find: findPrivileges, findOne: findPrivilege },
    membershipDAL: {
      isUserProjectMember,
      lockUserProjectMemberships,
      transaction: (cb: (tx: never) => Promise<unknown>) => cb(TX)
    }
  } as never);

  return {
    resource,
    isUserProjectMember,
    lockUserProjectMemberships,
    lockActiveGrant,
    createPrivilege,
    findPrivileges
  };
};

describe("secretAccessApprovalGlobalResource.buildEvent", () => {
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

    expect(resource.buildEvent({ event, request })).toMatchObject({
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

    expect(resource.buildEvent({ event: ApprovalNotificationEvent.ApprovedActionFailed, request })).toBeNull();
    expect(
      resource.buildEvent({ event: ApprovalNotificationEvent.Requested, request: { ...request, policyId: null } })
    ).toBeNull();
  });

  test("announces each later step of a request", () => {
    expect(buildResource().resource.announcesEachStep).toBe(true);
  });
});

describe("secretAccessApprovalGlobalResource.prepareGrant", () => {
  test("returns the grant for a requester who is still a member of the project", async () => {
    const { resource, isUserProjectMember } = buildResource();

    const spec = await resource.prepareGrant(approvedRequest);

    expect(isUserProjectMember).toHaveBeenCalledWith({ projectId: "project-1", userId: "user-1" });
    expect(spec.attributes).toEqual(approvedRequest.requestData.requestData);
    expect(spec.expiresAt).toBeInstanceOf(Date);
  });

  test("should expire the grant of a temporary request after its range", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-01T10:00:00.000Z"));
    try {
      const { resource } = buildResource();

      const spec = await resource.prepareGrant(approvedRequest);

      expect(spec.expiresAt).toEqual(new Date("2026-03-01T11:00:00.000Z"));
    } finally {
      vi.useRealTimers();
    }
  });

  test("should leave the grant of a permanent request without an expiry", async () => {
    const { resource } = buildResource();

    const spec = await resource.prepareGrant(permanentRequest);

    expect(spec).toEqual({ attributes: permanentRequestData, expiresAt: null });
  });

  test("refuses a requester who is no longer a member of the project", async () => {
    const { resource } = buildResource({ isRequesterProjectMember: false });

    await expect(resource.prepareGrant(approvedRequest)).rejects.toThrow(
      "The user who created this access request is no longer a member of this project, so access cannot be granted."
    );
  });

  test("refuses a request whose requester was deleted", async () => {
    const { resource } = buildResource();

    await expect(resource.prepareGrant({ ...approvedRequest, requesterId: null })).rejects.toThrow(
      "The user who created this access request no longer exists"
    );
  });
});

describe("secretAccessApprovalGlobalResource.afterGrantIssued", () => {
  test("writes the privilege linked to the grant under the membership lock", async () => {
    const { resource, lockUserProjectMemberships, createPrivilege, lockActiveGrant } = buildResource();

    await resource.afterGrantIssued({ request: approvedRequest, grant: issuedGrant, lockActiveGrant });

    expect(lockUserProjectMemberships).toHaveBeenCalledWith({ projectId: "project-1", userId: "user-1" }, TX);
    expect(lockActiveGrant).toHaveBeenCalledWith(expect.anything(), "grant-1");
    expect(createPrivilege).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: "user-1",
        projectId: "project-1",
        grantId: "grant-1",
        isTemporary: true,
        temporaryAccessStartTime: issuedGrant.createdAt,
        temporaryAccessEndTime: issuedGrant.expiresAt
      }),
      TX
    );
  });

  test("should write a relative temporary privilege carrying the requested permissions and range", async () => {
    const { resource, createPrivilege, lockActiveGrant } = buildResource();

    await resource.afterGrantIssued({ request: approvedRequest, grant: issuedGrant, lockActiveGrant });

    expect(createPrivilege).toHaveBeenCalledWith(
      expect.objectContaining({
        permissions: JSON.stringify(requestedPermissions),
        temporaryMode: TemporaryPermissionMode.Relative,
        temporaryRange: "1h"
      }),
      TX
    );
  });

  test("should write a permanent privilege for a permanent request", async () => {
    const { resource, createPrivilege, lockActiveGrant } = buildResource();

    await resource.afterGrantIssued({
      request: permanentRequest,
      grant: { ...issuedGrant, expiresAt: null },
      lockActiveGrant
    });

    expect(createPrivilege).toHaveBeenCalledTimes(1);
    const [privilege] = createPrivilege.mock.calls[0] as [Record<string, unknown>];
    expect(privilege).toMatchObject({
      actorUserId: "user-1",
      projectId: "project-1",
      grantId: "grant-1",
      permissions: JSON.stringify(requestedPermissions)
    });
    expect(privilege).not.toHaveProperty("isTemporary");
    expect(privilege).not.toHaveProperty("temporaryAccessEndTime");
  });

  test("writes nothing for a requester who is no longer a member of the project", async () => {
    const { resource, createPrivilege, lockActiveGrant } = buildResource({ isRequesterProjectMember: false });

    await expect(
      resource.afterGrantIssued({ request: approvedRequest, grant: issuedGrant, lockActiveGrant })
    ).resolves.toBeUndefined();

    expect(createPrivilege).not.toHaveBeenCalled();
  });

  test("writes nothing for a grant revoked before its privilege was written", async () => {
    const { resource, createPrivilege, lockActiveGrant } = buildResource({ isGrantActive: false });

    await expect(
      resource.afterGrantIssued({ request: approvedRequest, grant: issuedGrant, lockActiveGrant })
    ).resolves.toBeUndefined();

    expect(createPrivilege).not.toHaveBeenCalled();
  });

  test("writes nothing when the grant already has its privilege", async () => {
    const { resource, createPrivilege, lockActiveGrant } = buildResource({ existingPrivilege: { id: "privilege-1" } });

    await resource.afterGrantIssued({ request: approvedRequest, grant: issuedGrant, lockActiveGrant });

    expect(createPrivilege).not.toHaveBeenCalled();
  });
});

describe("secretAccessApprovalGlobalResource.matchPolicy", () => {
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

    const match = await resource.matchPolicy(reads, "project-1", {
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
      resource.matchPolicy(reads, "project-1", { envId: "env-1", secretPath: "/", permissions: [], isTemporary: false })
    ).resolves.toBeNull();
  });
});

describe("secretAccessApprovalGlobalResource.canAccess", () => {
  const permissions = [["read", "secrets", { environment: "dev", secretPath: { $glob: "/app" } }]];
  const inputs = { envId: "env-1", secretPath: "/app", permissions, isTemporary: false };
  const grant = (id: string) =>
    ({ id, expiresAt: null, attributes: { permissions, isTemporary: false, temporaryRange: null } }) as never;
  const readsWith = (grants: unknown[]) =>
    ({ listActiveGrants: vi.fn().mockResolvedValue(grants) }) as unknown as TApprovalReads;

  test("should return the matching grant whose privilege still exists", async () => {
    const { resource, findPrivileges } = buildResource({ privilegeGrantIds: ["grant-live"] });

    const active = await resource.canAccess(
      readsWith([grant("grant-gone"), grant("grant-live")]),
      "project-1",
      "user-1",
      inputs
    );

    expect(findPrivileges).toHaveBeenCalledWith({ $in: { grantId: ["grant-gone", "grant-live"] } });
    expect(active).toMatchObject({ id: "grant-live" });
  });

  test("should not count a grant whose privilege was deleted before its revocation ran", async () => {
    const { resource } = buildResource();

    await expect(
      resource.canAccess(readsWith([grant("grant-gone")]), "project-1", "user-1", inputs)
    ).resolves.toBeNull();
  });

  test("should not count a grant whose window has already ended", async () => {
    const { resource, findPrivileges } = buildResource({ privilegeGrantIds: ["grant-ended"] });
    const ended = { ...(grant("grant-ended") as object), expiresAt: new Date("2020-01-01T00:00:00.000Z") };

    await expect(resource.canAccess(readsWith([ended]), "project-1", "user-1", inputs)).resolves.toBeNull();
    expect(findPrivileges).not.toHaveBeenCalled();
  });

  test("should not look up privileges when no grant matches", async () => {
    const { resource, findPrivileges } = buildResource();

    await expect(
      resource.canAccess(readsWith([grant("grant-1")]), "project-1", "user-1", { ...inputs, isTemporary: true })
    ).resolves.toBeNull();
    expect(findPrivileges).not.toHaveBeenCalled();
  });
});
