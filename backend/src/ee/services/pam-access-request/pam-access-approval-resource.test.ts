import { TApprovalPolicyView } from "@app/domains/platform/approvals/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import {
  ApprovalAuditAction,
  ApprovalNotificationEvent,
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision
} from "@app/services/approval-policy/approval-policy-enums";

import { PamPolicyType } from "../pam/pam-policies";
import { pamAccessApprovalResourceFactory } from "./pam-access-approval-resource";
import { TPamAccessRequestData } from "./pam-access-request-types";

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ SITE_URL: "https://app.example.com" })
}));

const ACCOUNT_ID = "6cb4b2fa-1a9f-4b31-9f2d-6f3f5f9d4a11";
const FOLDER_ID = "9f8e7d6c-5b4a-4938-8271-6a5b4c3d2e33";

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

describe("pam access resource: validateConstraints", () => {
  const resource = buildResource();

  const policy = {
    constraints: { version: 1, constraints: { accessDuration: { min: "30m", max: "8h" } } }
  } as TApprovalPolicyView;

  const requestData = (duration: string) =>
    ({ accountId: ACCOUNT_ID, folderId: FOLDER_ID, duration }) as TPamAccessRequestData;

  test("accepts a duration inside the policy's window", () => {
    expect(resource.validateConstraints(policy, requestData("2h"))).toEqual({ valid: true, errors: undefined });
  });

  test("names the bound a duration missed", () => {
    expect(resource.validateConstraints(policy, requestData("5m")).errors).toEqual([
      "Access duration must be at least 30m"
    ]);
    expect(resource.validateConstraints(policy, requestData("2d")).errors).toEqual([
      "Access duration must be at most 8h"
    ]);
  });

  test("reports an unparseable duration rather than comparing NaN", () => {
    const result = resource.validateConstraints(policy, requestData("2h30m"));
    expect(result.valid).toBe(false);
    expect(result.errors?.[0]).toContain("Invalid access duration '2h30m'");
  });
});

describe("pam access resource: matchPolicy", () => {
  test("looks the policy up by the folder the account sits in", async () => {
    const policy = { id: "policy" };
    const listPolicies = vi.fn().mockResolvedValue([policy]);

    const matched = await buildResource().matchPolicy({ listPolicies } as never, "project", {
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
      buildResource().matchPolicy(reads, "project", { accountId: ACCOUNT_ID, folderId: FOLDER_ID })
    ).resolves.toBeNull();
  });
});

describe("pam access resource: prepareGrant", () => {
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
    const spec = await resource.prepareGrant!(request as never, null);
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

describe("pam access resource: allowsAutoApproval", () => {
  const PRIMARY = { primary: true };
  const ALLOWED = { [PamPolicyType.RequiresApproval]: true, [PamPolicyType.AllowAutoApproval]: true };

  const allows = async (account: Record<string, unknown> | null, requestData: Record<string, unknown>) => {
    const findByIdWithDetails = vi.fn(async () => account);
    const resource = pamAccessApprovalResourceFactory({
      pamAccountDAL: { findByIdWithDetails, primaryNode: () => PRIMARY }
    } as never);
    const allowed = await resource.allowsAutoApproval!({ projectId: "project", requestData });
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

describe("pam access resource: assertCanCreateRequest", () => {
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
    return resource.assertCanCreateRequest!({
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
    const notification = await resource.buildNotification!({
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
    const notification = await build().buildNotification!({
      event: ApprovalNotificationEvent.Requested,
      request: request("90m")
    });
    expect(notification?.email?.substitutions).toMatchObject({ accessDuration: "90 minutes" });
  });

  test("records the capped duration in the break-glass audit event", async () => {
    const event = (await build().buildAuditEvent!({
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

describe("pam access resource: buildNotification email", () => {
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
    const content = await buildWithFolder(folder).buildNotification!({
      event: ApprovalNotificationEvent.Requested,
      request
    });

    expect(Boolean(content?.email)).toBe(emailed);
    expect(content?.inApp).toBeDefined();
  });

  test("still emails approvers about break-glass use when request emails are off", async () => {
    const content = await buildWithFolder({ name: "prod", emailApproversOnRequest: false }).buildNotification!({
      event: ApprovalNotificationEvent.Bypassed,
      request,
      bypassReason: "outage"
    });

    expect(content?.email).toBeDefined();
  });
});

describe("pam access resource: review and break-glass checks", () => {
  const PROJECT_ID = "project";
  const approver = { id: "approver", type: ActorType.USER, orgId: "org" } as never;
  const requester = { id: "requester", type: ActorType.USER, orgId: "org" } as never;

  const request = {
    id: "request",
    projectId: PROJECT_ID,
    requesterId: "requester",
    type: ApprovalPolicyType.PamAccess,
    requestData: { version: 1, requestData: { accountId: ACCOUNT_ID, folderId: FOLDER_ID, duration: "1h" } }
  } as never;

  const build = ({
    account = { id: ACCOUNT_ID, name: "prod-db", projectId: PROJECT_ID, folderId: FOLDER_ID, templatePolicies: {} },
    stepApprovers = [{ type: "user", id: "approver" }],
    bypassers = [{ type: "user", id: "requester" }],
    hasPolicy = true,
    memberships = [{ id: "m-1", actorUserId: "approver", isActive: true }],
    roles = [{ membershipId: "m-1", isTemporary: false }]
  }: {
    account?: unknown;
    stepApprovers?: { type: string; id: string }[];
    bypassers?: { type: string; id: string }[];
    hasPolicy?: boolean;
    memberships?: { id: string; actorUserId?: string; actorGroupId?: string; isActive: boolean }[];
    roles?: { membershipId: string; isTemporary: boolean; temporaryAccessEndTime?: Date }[];
  } = {}) => {
    const resource = pamAccessApprovalResourceFactory({
      pamAccountDAL: { findByIdWithDetails: vi.fn().mockResolvedValue(account) },
      membershipDAL: { find: vi.fn().mockResolvedValue(memberships) },
      membershipRoleDAL: { find: vi.fn().mockResolvedValue(roles) }
    } as never);
    const reads = {
      listPolicies: vi
        .fn()
        .mockResolvedValue(hasPolicy ? [{ id: "policy", steps: [{ approvers: stepApprovers }], bypassers }] : [])
    } as never;
    const review = (decision: ApprovalRequestApprovalDecision, actor = approver, userGroupIds = new Set<string>()) =>
      resource.assertCanReview!({ reads, request, decision, actor, userGroupIds, stepApprovers: [] });
    const breakGlass = (actor = requester) =>
      resource.isBreakGlassEligible!({
        request,
        policy: {} as never,
        bypassers: bypassers as never,
        actor,
        userGroupIds: new Set()
      });
    return { resource, review, breakGlass };
  };

  const breakGlassTemplate = { [PamPolicyType.RequiresApproval]: true, [PamPolicyType.AllowBreakGlass]: true };
  const breakGlassAccount = {
    id: ACCOUNT_ID,
    name: "prod-db",
    projectId: PROJECT_ID,
    folderId: FOLDER_ID,
    templatePolicies: breakGlassTemplate
  };

  test("lets a current folder approver with an active membership decide", async () => {
    const { review } = build();

    await expect(review(ApprovalRequestApprovalDecision.Approved)).resolves.toBeUndefined();
    await expect(review(ApprovalRequestApprovalDecision.Rejected)).resolves.toBeUndefined();
  });

  test("refuses the requester approving their own request", async () => {
    const { review } = build({
      stepApprovers: [{ type: "user", id: "requester" }],
      memberships: [{ id: "m-1", actorUserId: "requester", isActive: true }]
    });

    await expect(review(ApprovalRequestApprovalDecision.Approved, requester)).rejects.toThrow(
      "You cannot approve your own request"
    );
    await expect(review(ApprovalRequestApprovalDecision.Rejected, requester)).resolves.toBeUndefined();
  });

  test("refuses an approval once the account moved to another folder, but still lets the approver reject", async () => {
    const { review } = build({
      account: { id: ACCOUNT_ID, projectId: PROJECT_ID, folderId: "another-folder", templatePolicies: {} }
    });

    await expect(review(ApprovalRequestApprovalDecision.Approved)).rejects.toThrow(
      "This request is no longer valid because the account has moved or been removed"
    );
    await expect(review(ApprovalRequestApprovalDecision.Rejected)).resolves.toBeUndefined();
  });

  test("refuses an approval once the account was deleted", async () => {
    const { review } = build({ account: null });

    await expect(review(ApprovalRequestApprovalDecision.Approved)).rejects.toThrow(
      "This request is no longer valid because the account has moved or been removed"
    );
  });

  test("refuses a decision once the folder has no approval policy", async () => {
    const { review } = build({ hasPolicy: false });

    await expect(review(ApprovalRequestApprovalDecision.Rejected)).rejects.toThrow(
      "Approval policy no longer exists for this folder"
    );
  });

  test("refuses an approver the folder's current policy no longer names", async () => {
    const { review } = build({ stepApprovers: [{ type: "user", id: "someone-else" }] });

    await expect(review(ApprovalRequestApprovalDecision.Rejected)).rejects.toThrow(
      "You are no longer an eligible approver for this folder"
    );
  });

  test("lets an approver the current policy names through a group decide", async () => {
    const { review } = build({
      stepApprovers: [{ type: "group", id: "group-1" }],
      memberships: [{ id: "m-1", actorGroupId: "group-1", isActive: true }]
    });

    await expect(
      review(ApprovalRequestApprovalDecision.Approved, approver, new Set(["group-1"]))
    ).resolves.toBeUndefined();
  });

  test.each([
    ["has no folder membership", [], []],
    ["has a deactivated folder membership", [{ id: "m-1", actorUserId: "approver", isActive: false }], undefined],
    [
      "holds only a temporary folder role that has ended",
      undefined,
      [{ membershipId: "m-1", isTemporary: true, temporaryAccessEndTime: new Date(Date.now() - 60_000) }]
    ]
  ] as const)("refuses an approver who %s", async (_label, memberships, roles) => {
    const { review } = build({
      ...(memberships && { memberships: [...memberships] }),
      ...(roles && { roles: [...roles] })
    });

    await expect(review(ApprovalRequestApprovalDecision.Rejected)).rejects.toThrow(
      "You are no longer an eligible approver for this folder"
    );
  });

  test("lets a bypasser who is a folder member break glass on an account whose template allows it", async () => {
    const { breakGlass } = build({
      account: breakGlassAccount,
      memberships: [{ id: "m-1", actorUserId: "requester", isActive: true }]
    });

    await expect(breakGlass()).resolves.toBe(true);
  });

  test.each([
    ["a machine identity", { account: breakGlassAccount }, { id: "requester", type: ActorType.IDENTITY, orgId: "org" }],
    ["an account whose template doesn't allow break-glass", {}, undefined],
    ["a requester the policy doesn't list as a bypasser", { account: breakGlassAccount, bypassers: [] }, undefined],
    ["a bypasser who isn't a folder member", { account: breakGlassAccount, memberships: [] }, undefined],
    ["an account that moved out of the folder", { account: { ...breakGlassAccount, folderId: "other" } }, undefined]
  ] as const)("doesn't let %s break glass", async (_label, options, actor) => {
    const { breakGlass } = build({
      memberships: [{ id: "m-1", actorUserId: "requester", isActive: true }],
      ...(options as Parameters<typeof build>[0])
    });

    await expect(breakGlass(actor as never)).resolves.toBe(false);
  });
});

describe("pam access resource: canAccess", () => {
  const grant = (overrides: Record<string, unknown> = {}) => ({
    id: "grant",
    expiresAt: null,
    attributes: { accountId: ACCOUNT_ID, folderId: FOLDER_ID, accessType: "session" },
    ...overrides
  });

  const access = async (grants: unknown[], inputs: Record<string, unknown>) => {
    const listActiveGrants = vi
      .fn()
      .mockImplementation(async ({ grantee }: { grantee: { isMachineIdentity: boolean } }) =>
        grantee.isMachineIdentity ? [] : grants
      );
    return buildResource().canAccess!({ listActiveGrants } as never, "project", "user", inputs);
  };

  test("finds an unexpired grant for the account, folder and access type", async () => {
    const found = await access([grant()], { accountId: ACCOUNT_ID, folderId: FOLDER_ID });

    expect(found?.id).toBe("grant");
  });

  test("ignores a grant past its expiry that the cleanup hasn't marked yet", async () => {
    const found = await access([grant({ expiresAt: new Date(Date.now() - 60_000) })], {
      accountId: ACCOUNT_ID,
      folderId: FOLDER_ID
    });

    expect(found).toBeNull();
  });

  test("ignores a grant for another access type or folder", async () => {
    const credentials = await access([grant()], {
      accountId: ACCOUNT_ID,
      folderId: FOLDER_ID,
      accessType: "credential"
    });
    const moved = await access([grant()], { accountId: ACCOUNT_ID, folderId: "another-folder" });

    expect([credentials, moved]).toEqual([null, null]);
  });
});
