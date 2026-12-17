import type {
  TApprovalGrantView,
  TApprovalPolicyView,
  TApprovalReads,
  TApprovalRequestView
} from "@app/domains/platform/approvals/ce/module";

import { secretAccessApprovalGlobalResourceFactory } from "./secret-access-policy-factory";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const TX = { tx: true } as never;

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

const issuedGrant = {
  id: "grant-1",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  expiresAt: new Date("2026-01-01T01:00:00Z")
} as unknown as TApprovalGrantView;

const buildResource = ({
  isRequesterProjectMember = true,
  existingPrivilege
}: { isRequesterProjectMember?: boolean; existingPrivilege?: { id: string } } = {}) => {
  const isUserProjectMember = vi.fn().mockResolvedValue(isRequesterProjectMember);
  const lockUserProjectMemberships = vi.fn().mockResolvedValue(isRequesterProjectMember);
  const createPrivilege = vi.fn().mockResolvedValue({ id: "privilege-1" });
  const findPrivilege = vi.fn().mockResolvedValue(existingPrivilege);
  const findEnvironments = vi.fn();

  const resource = secretAccessApprovalGlobalResourceFactory({
    approvalPolicySecretEnvironmentDAL: { find: findEnvironments },
    additionalPrivilegeDAL: { create: createPrivilege, findOne: findPrivilege },
    membershipDAL: {
      isUserProjectMember,
      lockUserProjectMemberships,
      transaction: (cb: (tx: never) => Promise<unknown>) => cb(TX)
    }
  } as never);

  return { resource, isUserProjectMember, lockUserProjectMemberships, createPrivilege, findEnvironments };
};

describe("secretAccessApprovalGlobalResource.prepareGrant", () => {
  test("returns the grant for a requester who is still a member of the project", async () => {
    const { resource, isUserProjectMember } = buildResource();

    const spec = await resource.prepareGrant(approvedRequest);

    expect(isUserProjectMember).toHaveBeenCalledWith({ projectId: "project-1", userId: "user-1" });
    expect(spec.attributes).toEqual(approvedRequest.requestData.requestData);
    expect(spec.expiresAt).toBeInstanceOf(Date);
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
    const { resource, lockUserProjectMemberships, createPrivilege } = buildResource();

    await resource.afterGrantIssued({ request: approvedRequest, grant: issuedGrant });

    expect(lockUserProjectMemberships).toHaveBeenCalledWith({ projectId: "project-1", userId: "user-1" }, TX);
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

  test("writes nothing for a requester who is no longer a member of the project", async () => {
    const { resource, createPrivilege } = buildResource({ isRequesterProjectMember: false });

    await expect(resource.afterGrantIssued({ request: approvedRequest, grant: issuedGrant })).resolves.toBeUndefined();

    expect(createPrivilege).not.toHaveBeenCalled();
  });

  test("writes nothing when the grant already has its privilege", async () => {
    const { resource, createPrivilege } = buildResource({ existingPrivilege: { id: "privilege-1" } });

    await resource.afterGrantIssued({ request: approvedRequest, grant: issuedGrant });

    expect(createPrivilege).not.toHaveBeenCalled();
  });
});

describe("secretAccessApprovalGlobalResource.matchPolicy", () => {
  const policy = (id: string, createdAt: string) =>
    ({ id, createdAt: new Date(createdAt), steps: [], bypassers: [] }) as unknown as TApprovalPolicyView;

  test("matches only policies attached to the environment, most specific path first", async () => {
    const { resource, findEnvironments } = buildResource();
    const policies = [policy("p-root", "2026-01-01"), policy("p-app", "2026-01-02"), policy("p-other", "2026-01-03")];
    const listPolicies = vi.fn().mockResolvedValue(policies);
    const reads = { listPolicies } as unknown as TApprovalReads;
    findEnvironments.mockResolvedValue([
      { policyId: "p-root", envId: "env-1", secretPath: "/**" },
      { policyId: "p-app", envId: "env-1", secretPath: "/app/**" }
    ]);

    const match = await resource.matchPolicy(reads, "project-1", {
      envId: "env-1",
      secretPath: "/app/db",
      permissions: [],
      isTemporary: false
    });

    expect(listPolicies).toHaveBeenCalledWith({ type: "secret-access", projectId: "project-1" });
    expect(findEnvironments).toHaveBeenCalledWith({
      envId: "env-1",
      $in: { policyId: ["p-root", "p-app", "p-other"] }
    });
    expect(match).toBe(policies[1]);
  });

  test("returns null when no policy is attached to the environment", async () => {
    const { resource, findEnvironments } = buildResource();
    const reads = { listPolicies: vi.fn().mockResolvedValue([policy("p-root", "2026-01-01")]) } as never;
    findEnvironments.mockResolvedValue([]);

    await expect(
      resource.matchPolicy(reads, "project-1", { envId: "env-1", secretPath: "/", permissions: [], isTemporary: false })
    ).resolves.toBeNull();
  });
});
