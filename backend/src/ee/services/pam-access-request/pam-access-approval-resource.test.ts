import { ResourceType } from "@app/db/schemas";
import { RESOURCE_SCOPE } from "@app/db/schemas/models";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { FakeMembershipService } from "@app/domains/platform/access-control/ce/testing/fake-membership-service";
import {
  ApprovalAuditAction,
  ApprovalNotificationEvent,
  ApprovalPolicyType,
  ApproverType,
  TApprovalPolicyView,
  TApprovalRequestView,
  TGrantOutcome
} from "@app/domains/platform/approvals/ce/module";
import { grantOutcomeOf } from "@app/domains/platform/approvals/ce/testing/outcome-of";
import { ActorType } from "@app/lib/auth/actor-types";

import { PamDevicePostureCheck, PamDevicePostureProvider } from "../pam-device-posture/pam-device-posture-enums";
import { toSentinelOneDeviceFacts } from "../pam-device-posture/pam-device-posture-fns";
import { PamPolicyType } from "../pam/pam-policies";
import { pamAccessApprovalResourceFactory } from "./pam-access-approval-resource";
import { TPamAccessRequestData } from "./pam-access-request-types";

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ SITE_URL: "https://app.example.com" })
}));

const ACCOUNT_ID = "6cb4b2fa-1a9f-4b31-9f2d-6f3f5f9d4a11";
const FOLDER_ID = "9f8e7d6c-5b4a-4938-8271-6a5b4c3d2e33";

type TAssertRequestValid = (request: TApprovalRequestView) => Promise<void>;

const buildResource = () => pamAccessApprovalResourceFactory({} as never);

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getConfig: () => ({ SITE_URL: "http://localhost" })
}));

vi.mock("../pam/pam-permission", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  verifyProductMembership: vi.fn(async () => undefined),
  checkAccountAccess: vi.fn(async () => undefined)
}));

describe("pam access resource: policy.validate", () => {
  const resource = buildResource();

  const policy = {
    constraints: { version: 1, constraints: { accessDuration: { min: "30m", max: "8h" } } }
  } as TApprovalPolicyView;

  const requestData = (duration: string) =>
    ({ accountId: ACCOUNT_ID, folderId: FOLDER_ID, duration }) as TPamAccessRequestData;

  test("accepts a duration inside the policy's window", () => {
    expect(resource.policy.validate(policy, requestData("2h"))).toEqual({ valid: true, errors: undefined });
  });

  test("names the bound a duration missed", () => {
    expect(resource.policy.validate(policy, requestData("5m")).errors).toEqual([
      "Access duration must be at least 30m"
    ]);
    expect(resource.policy.validate(policy, requestData("2d")).errors).toEqual(["Access duration must be at most 8h"]);
  });

  test("reports an unparseable duration rather than comparing NaN", () => {
    const result = resource.policy.validate(policy, requestData("2h30m"));
    expect(result.valid).toBe(false);
    expect(result.errors?.[0]).toContain("Invalid access duration '2h30m'");
  });
});

describe("pam access resource: policy.match", () => {
  test("looks the policy up by the folder the account sits in", async () => {
    const policy = { id: "policy" };
    const listPolicies = vi.fn().mockResolvedValue([policy]);

    const matched = await buildResource().policy.match({ listPolicies } as never, "project", {
      accountId: ACCOUNT_ID,
      folderId: FOLDER_ID
    });

    expect(matched).toBe(policy);
    expect(listPolicies).toHaveBeenCalledWith({
      type: ApprovalPolicyType.PamAccess,
      projectId: "project",
      scopeType: "pam-folder",
      scopeId: FOLDER_ID
    });
  });

  test("returns null for a folder with no policy", async () => {
    const reads = { listPolicies: vi.fn().mockResolvedValue([]) } as never;

    await expect(
      buildResource().policy.match(reads, "project", { accountId: ACCOUNT_ID, folderId: FOLDER_ID })
    ).resolves.toBeNull();
  });
});

describe("pam access resource: outcome.prepare", () => {
  const HOUR_MS = 3_600_000;
  const PRIMARY = { primary: true };

  const grantFor = async (duration: string, templatePolicies: unknown) => {
    const findByIdWithDetails = vi.fn(async () => (templatePolicies === undefined ? null : { templatePolicies }));
    const resource = pamAccessApprovalResourceFactory({
      pamAccountDAL: { findByIdWithDetails, primaryNode: () => PRIMARY }
    } as never);
    const request = {
      id: "request",
      projectId: "project",
      type: ApprovalPolicyType.PamAccess,
      autoApprovalEvidence: null,
      requestData: { version: 1, requestData: { accountId: ACCOUNT_ID, folderId: FOLDER_ID, duration } }
    };
    const before = Date.now();
    const spec = await grantOutcomeOf(resource).prepare(request as never, null);
    expect(findByIdWithDetails).toHaveBeenCalledWith(ACCOUNT_ID, PRIMARY);
    expect(spec?.attributes).toEqual({ accountId: ACCOUNT_ID, folderId: FOLDER_ID, accessType: "session" });
    return (spec!.expiresAt as Date).getTime() - before;
  };

  const expectTtl = (ttl: number, expectedMs: number) => {
    expect(ttl).toBeGreaterThanOrEqual(expectedMs);
    expect(ttl).toBeLessThan(expectedMs + 5000);
  };

  test("grants the requested duration when it is within the template max", async () => {
    expectTtl(
      await grantFor("1h", { [PamPolicyType.RequiresApproval]: true, [PamPolicyType.MaxAccessDuration]: 86_400 }),
      HOUR_MS
    );
  });

  test("caps a request raised before the template max was lowered", async () => {
    expectTtl(
      await grantFor("7d", { [PamPolicyType.RequiresApproval]: true, [PamPolicyType.MaxAccessDuration]: 3600 }),
      HOUR_MS
    );
  });

  test("grants the requested duration when the template has no max", async () => {
    expectTtl(await grantFor("3d", { [PamPolicyType.RequiresApproval]: true }), 72 * HOUR_MS);
  });

  test("ignores a stored max once approval is off", async () => {
    expectTtl(await grantFor("3d", { [PamPolicyType.MaxAccessDuration]: 3600 }), 72 * HOUR_MS);
  });

  test("grants the requested duration when the account is gone", async () => {
    expectTtl(await grantFor("2h", undefined), 2 * HOUR_MS);
  });
});

describe("pam access resource: autoApproval.allows", () => {
  const PRIMARY = { primary: true };
  const ALLOWED = { [PamPolicyType.RequiresApproval]: true, [PamPolicyType.AllowAutoApproval]: true };

  const allows = async (account: Record<string, unknown> | null, requestData: Record<string, unknown>) => {
    const findByIdWithDetails = vi.fn(async () => account);
    const resource = pamAccessApprovalResourceFactory({
      pamAccountDAL: { findByIdWithDetails, primaryNode: () => PRIMARY }
    } as never);
    const allowed = await resource.features!.autoApproval!.allows!({ projectId: "project", requestData });
    return { allowed, findByIdWithDetails };
  };

  test("reads the template from the primary", async () => {
    const { allowed, findByIdWithDetails } = await allows(
      { projectId: "project", folderId: FOLDER_ID, templatePolicies: ALLOWED },
      { accountId: ACCOUNT_ID, folderId: FOLDER_ID }
    );

    expect(allowed).toBe(true);
    expect(findByIdWithDetails).toHaveBeenCalledWith(ACCOUNT_ID, PRIMARY);
  });

  test("refuses once the account moved out of the requested folder", async () => {
    const { allowed } = await allows(
      { projectId: "project", folderId: "other-folder", templatePolicies: ALLOWED },
      { accountId: ACCOUNT_ID, folderId: FOLDER_ID }
    );

    expect(allowed).toBe(false);
  });

  test("allows a read that names no folder, as the approver roster sends", async () => {
    const { allowed } = await allows(
      { projectId: "project", folderId: FOLDER_ID, templatePolicies: ALLOWED },
      { accountId: ACCOUNT_ID, accessType: "session" }
    );

    expect(allowed).toBe(true);
  });

  test("refuses once the template turned auto-approval off", async () => {
    const { allowed } = await allows(
      { projectId: "project", folderId: FOLDER_ID, templatePolicies: { [PamPolicyType.RequiresApproval]: true } },
      { accountId: ACCOUNT_ID, folderId: FOLDER_ID }
    );

    expect(allowed).toBe(false);
  });
});

describe("pam access resource: outcome.revokeInTransaction", () => {
  const TRX = { executionPromise: Promise.resolve() };
  const grant = {
    id: "grant",
    granteeUserId: "user",
    granteeMachineIdentityId: null,
    attributes: { accountId: ACCOUNT_ID, accessType: "session" }
  } as never;

  const revoke = (update: () => Promise<unknown>) => {
    const publish = vi.fn(async () => undefined);
    const find = vi.fn(async () => [{ id: "session", gatewayId: null, accountType: "postgres" }]);
    const { outcome } = pamAccessApprovalResourceFactory({
      pamSessionDAL: { find, update },
      userDAL: { findById: vi.fn(async () => ({ email: "admin@example.com" })) },
      eventBusService: { publish }
    } as never);
    const hook = (outcome as TGrantOutcome).revokeInTransaction;
    if (typeof hook !== "function") throw new Error("revokeInTransaction is not implemented");
    return { publish, revoked: hook(sealKnexTransaction(TRX as never), { grant, actorId: "admin" }) };
  };

  test("terminates live sessions in the revocation's transaction and signals only when told to", async () => {
    const update = vi.fn(async () => undefined);
    const { publish, revoked } = revoke(update);
    const sendSignals = await revoked;

    expect(update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ status: "terminated" }), TRX);
    expect(publish).not.toHaveBeenCalled();
    sendSignals();
    expect(publish).toHaveBeenCalledTimes(1);
  });

  test("fails the revocation when the sessions can't be terminated", async () => {
    const { revoked } = revoke(async () => {
      throw new Error("update failed");
    });

    await expect(revoked).rejects.toThrow("update failed");
  });
});

describe("pam access resource: autoApproval.getDevice", () => {
  const CONNECTION_ID = "2b1f0c9e-8d7a-4c6b-9a5e-4f3d2c1b0a99";
  const USER_ID = "user";
  const facts = {
    [CONNECTION_ID]: {
      facts: toSentinelOneDeviceFacts({
        serial: "C02X",
        agent: {
          osType: "macos",
          osName: "macOS",
          osRevision: "15.4.1 (24E263)",
          isActive: true,
          infected: false,
          activeThreats: 0,
          operationalState: "na",
          encryptedApplications: false
        } as never
      })
    }
  };
  const verification = {
    id: "verification",
    userId: USER_ID,
    accountId: ACCOUNT_ID,
    accessType: "session",
    deviceSerialNumber: "C02X",
    facts
  };

  const getDevice = async ({
    diskEncrypted = false,
    row = {}
  }: { diskEncrypted?: boolean; row?: Record<string, unknown> } = {}) => {
    const policy = {
      providers: [
        {
          provider: PamDevicePostureProvider.SentinelOne,
          connectionId: CONNECTION_ID,
          checks: {
            [PamDevicePostureCheck.DiskEncrypted]: diskEncrypted,
            [PamDevicePostureCheck.MinimumOsVersion]: null
          }
        }
      ]
    };
    const resource = pamAccessApprovalResourceFactory({
      pamAccountDAL: {
        findByIdWithDetails: async () => ({ templatePolicies: { [PamPolicyType.DevicePosture]: policy } })
      },
      pamDeviceVerificationDAL: { findById: async () => ({ ...verification, completedAt: new Date(), ...row }) }
    } as never);
    return resource.features!.autoApproval!.getDevice!({
      projectId: "project",
      requestData: { accountId: ACCOUNT_ID, deviceVerificationId: "verification" },
      actor: { id: USER_ID } as never
    });
  };

  test("should judge the device by the account template's posture policy", async () => {
    const compliant = await getDevice();
    const unencrypted = await getDevice({ diskEncrypted: true });

    expect(compliant).toMatchObject({ verificationId: "verification", serialNumber: "C02X", facts, error: null });
    expect(compliant!.checks.map(({ passed }) => passed)).toEqual([true]);
    expect(unencrypted!.checks.map(({ passed }) => passed)).toEqual([true, false]);
  });

  test("should report an error when the device has no facts from the policy's provider", async () => {
    expect((await getDevice({ row: { facts: null } }))!.error).toBe("The device wasn't checked with this provider.");
  });

  test("should supply no device for another user's verification", async () => {
    expect(await getDevice({ row: { userId: "someone-else" } })).toBeNull();
  });
});

describe("pam access resource: requests.assertCanCreate", () => {
  // A policy with no steps fails the approver check, which runs right after the duration check.
  const PASSED = "This folder's approval policy has no approvers configured";

  const create = (duration: string, templatePolicies: unknown) => {
    const resource = pamAccessApprovalResourceFactory({
      pamAccountDAL: {
        findByIdWithDetails: vi.fn(async () => ({
          id: ACCOUNT_ID,
          projectId: "project",
          folderId: FOLDER_ID,
          accountType: "postgres",
          templatePolicies
        }))
      }
    } as never);
    return resource.requests!.assertCanCreate!({
      projectId: "project",
      policy: { id: "policy", steps: [] },
      requestData: { accountId: ACCOUNT_ID, folderId: FOLDER_ID, duration },
      actor: { type: "user", id: "user", authMethod: null, orgId: "org" },
      hasAutoApprovalRules: false,
      skipsAutoApproval: false
    } as never);
  };

  const capped = (seconds: number) => ({
    [PamPolicyType.RequiresApproval]: true,
    [PamPolicyType.MaxAccessDuration]: seconds
  });

  test("rejects a request longer than the template max, naming the exact max", async () => {
    await expect(create("2h", capped(5400))).rejects.toMatchObject({
      name: "PAM_ACCESS_DURATION_EXCEEDED",
      message: "Access duration must be at most 90 minutes, the maximum set on this account's template"
    });
  });

  test("accepts a request at exactly the template max", async () => {
    await expect(create("90m", capped(5400))).rejects.toThrow(PASSED);
  });

  test("accepts any duration when the template has no max", async () => {
    await expect(create("7d", { [PamPolicyType.RequiresApproval]: true })).rejects.toThrow(PASSED);
  });
});

describe("pam access resource: break-glass notification", () => {
  test("reports the granted duration when the template max cut the request short", async () => {
    const resource = pamAccessApprovalResourceFactory({
      pamAccountDAL: {
        findByIdWithDetails: vi.fn(async () => ({
          name: "pg",
          templatePolicies: { [PamPolicyType.RequiresApproval]: true, [PamPolicyType.MaxAccessDuration]: 3600 }
        }))
      },
      pamFolderDAL: { findById: vi.fn(async () => ({ name: "folder" })) },
      pamFolderNotificationConfigDAL: { findByFolderId: vi.fn(async () => []) }
    } as never);
    const notification = await resource.messages!.notification!({
      event: ApprovalNotificationEvent.Bypassed,
      request: {
        id: "request",
        organizationId: "org",
        requesterName: "Requester",
        requestData: { version: 1, requestData: { accountId: ACCOUNT_ID, folderId: FOLDER_ID, duration: "7d" } }
      },
      bypassReason: "outage needs access"
    } as never);
    expect(notification?.email?.substitutions).toMatchObject({ accessDuration: "1 hour" });
  });
});

describe("pam access resource: exact durations", () => {
  const capped = { [PamPolicyType.RequiresApproval]: true, [PamPolicyType.MaxAccessDuration]: 3600 };
  const build = () =>
    pamAccessApprovalResourceFactory({
      pamAccountDAL: { findByIdWithDetails: vi.fn(async () => ({ name: "pg", templatePolicies: capped })) },
      pamFolderDAL: { findById: vi.fn(async () => ({ name: "folder", emailApproversOnRequest: true })) },
      pamFolderNotificationConfigDAL: { findByFolderId: vi.fn(async () => []) }
    } as never);
  const request = (duration: string) =>
    ({
      id: "request",
      organizationId: "org",
      requesterName: "Requester",
      requestData: { version: 1, requestData: { accountId: ACCOUNT_ID, folderId: FOLDER_ID, duration } }
    }) as never;

  test("names a 90-minute request exactly in the request email", async () => {
    const notification = await build().messages!.notification!({
      event: ApprovalNotificationEvent.Requested,
      request: request("90m")
    });
    expect(notification?.email?.substitutions).toMatchObject({ accessDuration: "90 minutes" });
  });

  test("records the capped duration in the break-glass audit event", async () => {
    const event = (await build().messages!.audit!({
      reads: { findPolicy: vi.fn(async () => null) },
      action: ApprovalAuditAction.RequestBypassed,
      request: request("7d"),
      grantId: "grant",
      actorId: "user",
      bypassReason: "outage"
    } as never)) as { metadata: unknown } | null;
    expect(event?.metadata).toMatchObject({ accessDuration: "1h" });
  });
});

describe("pam access resource: notification email", () => {
  const buildWithFolder = (folder: { name: string; emailApproversOnRequest: boolean } | null) =>
    pamAccessApprovalResourceFactory({
      pamAccountDAL: { findByIdWithDetails: vi.fn().mockResolvedValue({ name: "prod-db" }) },
      pamFolderDAL: { findById: vi.fn().mockResolvedValue(folder) },
      pamFolderNotificationConfigDAL: { findByFolderId: vi.fn().mockResolvedValue([]) }
    } as never);

  const request = {
    id: "request",
    organizationId: "org",
    requesterName: "Jane",
    requesterEmail: "jane@example.com",
    requestData: { version: 1, requestData: { accountId: ACCOUNT_ID, folderId: FOLDER_ID, duration: "1h" } }
  } as never;

  test.each([
    ["off", { name: "prod", emailApproversOnRequest: false }, false],
    ["on", { name: "prod", emailApproversOnRequest: true }, true],
    ["unknown for a deleted folder", null, true]
  ])("emails approvers about a new request when the folder setting is %s", async (_label, folder, emailed) => {
    const content = await buildWithFolder(folder).messages!.notification!({
      event: ApprovalNotificationEvent.Requested,
      request
    });

    expect(Boolean(content?.email)).toBe(emailed);
    expect(content?.inApp).toBeDefined();
  });

  test("still emails approvers about break-glass use when request emails are off", async () => {
    const content = await buildWithFolder({ name: "prod", emailApproversOnRequest: false }).messages!.notification!({
      event: ApprovalNotificationEvent.Bypassed,
      request,
      bypassReason: "outage"
    });

    expect(content?.email).toBeDefined();
  });
});

describe("pam access resource: review and break-glass checks", () => {
  const PROJECT_ID = "project";
  const ORG_ID = "org";
  const requester = { id: "requester", type: ActorType.USER, orgId: ORG_ID } as never;

  const request = {
    id: "request",
    projectId: PROJECT_ID,
    requesterId: "requester",
    type: ApprovalPolicyType.PamAccess,
    requestData: { version: 1, requestData: { accountId: ACCOUNT_ID, folderId: FOLDER_ID, duration: "1h" } }
  } as never;

  const breakGlassAccount = {
    id: ACCOUNT_ID,
    name: "prod-db",
    projectId: PROJECT_ID,
    folderId: FOLDER_ID,
    templatePolicies: { [PamPolicyType.RequiresApproval]: true, [PamPolicyType.AllowBreakGlass]: true }
  };

  const build = (account: unknown = breakGlassAccount) => {
    const membershipService = new FakeMembershipService();
    const { groupService, seed } = membershipService.access;
    const resource = pamAccessApprovalResourceFactory({
      pamAccountDAL: { findByIdWithDetails: vi.fn().mockResolvedValue(account) },
      membershipService,
      groupService
    } as never);
    const joinFolder = (userId: string) =>
      seed.membership({
        scope: RESOURCE_SCOPE,
        orgId: ORG_ID,
        projectId: PROJECT_ID,
        resourceType: ResourceType.PamFolder,
        resourceId: FOLDER_ID,
        actor: { userId }
      });
    const assertRequestValid = async () => (resource.decision.assertRequestValid as TAssertRequestValid)(request);
    const breakGlass = ({ actor = requester, bypasserId = "requester" } = {}) =>
      resource.features!.breakGlass!.isEligible({
        request,
        policy: {} as never,
        bypassers: [{ type: ApproverType.User, id: bypasserId }],
        actor,
        userGroupIds: new Set()
      });
    return { resource, joinFolder, assertRequestValid, breakGlass };
  };

  test("lets a request be approved while its account is still in the folder", async () => {
    await expect(build().assertRequestValid()).resolves.toBeUndefined();
  });

  test.each([
    ["moved to another folder", { ...breakGlassAccount, folderId: "another-folder" }],
    ["was deleted", null]
  ])("refuses an approval once the account %s", async (_label, account) => {
    await expect(build(account).assertRequestValid()).rejects.toThrow(
      "This request is no longer valid because the account has moved or been removed"
    );
  });

  test("holds reviewers to the folder's current policy, and never the requester", () => {
    expect(build().resource.approvers).toMatchObject({
      requireCurrentPolicy: true,
      selfApproval: { deny: "You cannot approve your own request" },
      refusals: {
        noAccess: "You are no longer an eligible approver for this folder",
        policyGone: "Approval policy no longer exists for this folder"
      }
    });
  });

  test("names what a folder setup's outsiders were picked for", async () => {
    const { resource, joinFolder } = build();
    await joinFolder("member");
    const member = { type: ApproverType.User, id: "member" };
    const outsider = { type: ApproverType.User, id: "outsider" };
    const check = (approvers: (typeof member)[], bypassers: (typeof member)[]) =>
      resource.assertFolderMembers({
        orgId: ORG_ID,
        projectId: PROJECT_ID,
        folderId: FOLDER_ID,
        approvers,
        bypassers
      });

    await expect(check([member], [member])).resolves.toBeUndefined();
    await expect(check([member, outsider], [])).rejects.toThrow("Approvers must be members of the folder");
    await expect(check([member], [outsider])).rejects.toThrow("Break-glass users must be members of the folder");
  });

  test("lets a bypasser who is a folder member break glass on an account whose template allows it", async () => {
    const { breakGlass, joinFolder } = build();
    await joinFolder("requester");

    await expect(breakGlass()).resolves.toBe(true);
  });

  test("doesn't let a bypasser who isn't a folder member break glass", async () => {
    await expect(build().breakGlass()).resolves.toBe(false);
  });

  test.each([
    ["a machine identity", {}, { actor: { id: "requester", type: ActorType.IDENTITY, orgId: ORG_ID } as never }],
    ["an account whose template doesn't allow break-glass", { templatePolicies: {} }, {}],
    ["a requester the policy doesn't list as a bypasser", {}, { bypasserId: "someone-else" }],
    ["an account that moved out of the folder", { folderId: "other" }, {}]
  ])("doesn't let %s break glass", async (_label, account, args) => {
    const { breakGlass, joinFolder } = build({ ...breakGlassAccount, ...account });
    await joinFolder("requester");

    await expect(breakGlass(args)).resolves.toBe(false);
  });
});

describe("pam access resource: outcome.matches", () => {
  const outcome = grantOutcomeOf(buildResource());
  const grant = { accountId: ACCOUNT_ID, folderId: FOLDER_ID, accessType: "session" };

  test("matches a grant for the account, folder and access type", () => {
    expect(outcome.matches(grant, { accountId: ACCOUNT_ID, folderId: FOLDER_ID, accessType: "session" })).toBe(true);
  });

  test("ignores a grant for another access type or folder", () => {
    expect(outcome.matches(grant, { accountId: ACCOUNT_ID, folderId: FOLDER_ID, accessType: "credential" })).toBe(
      false
    );
    expect(outcome.matches(grant, { accountId: ACCOUNT_ID, folderId: "another-folder", accessType: "session" })).toBe(
      false
    );
  });

  test("matches every grant on the account when no access type is named", () => {
    expect(outcome.matches(grant, { accountId: ACCOUNT_ID })).toBe(true);
    expect(outcome.matches(grant, { accountId: "another-account" })).toBe(false);
  });
});
