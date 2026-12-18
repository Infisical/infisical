import { vi } from "vitest";

import { Permission } from "@app/domains/platform/access-control/ce/module";
import { AlertPermissionAction } from "@app/domains/platform/alerting/ce/module";
import { ApproverType } from "@app/domains/platform/approvals/ce/module";
import { ProjectPermissionActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { FolderGrants } from "@app/domains/secrets-manager/secrets/ce/module";
import { SecretAccessRequestEvent } from "@app/ee/services/access-approval-request/access-approval-request-events";
import { SecretChangeRequestEvent } from "@app/ee/services/secret-change-request/secret-change-request-events";
import { ApprovalPolicyType } from "@app/services/approval-policy/approval-policy-enums";

import {
  secretAccessPolicyAlertProviderFactory,
  secretChangePolicyAlertProviderFactory
} from "./secret-approval-policy-alert-provider";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ SITE_URL: "https://app.infisical.com" })
}));

const POLICY_ID = "6f1c2a52-6a8e-4b0e-9d4f-0c7a5d3e8b11";
const SCOPE = {
  orgId: "org-1",
  projectId: "proj-1",
  resourceId: POLICY_ID,
  condition: null,
  payload: { stepNumber: 1 }
};

const REQUESTER = { requesterName: "Alice Smith", requesterEmail: "alice@example.com" };
const IN_POLICY = { organizationId: "org-1", projectId: "proj-1", policyId: POLICY_ID };
const stepOf = (stepNumber: number, approvers: { type: ApproverType; id: string }[]) => ({ stepNumber, approvers });

// req-1 has two steps: a user and a group approve the first, another user the second.
const ACCESS_REQUEST = {
  ...REQUESTER,
  ...IN_POLICY,
  id: "req-1",
  requestData: {
    version: 1,
    requestData: {
      permissions: [["read", "secrets", { environment: "prod", secretPath: { $glob: "/payments" } }]],
      isTemporary: true,
      temporaryRange: "4h"
    }
  },
  justification: "Debugging incident 123",
  steps: [
    stepOf(1, [
      { type: ApproverType.User, id: "user-1" },
      { type: ApproverType.Group, id: "group-1" }
    ]),
    stepOf(2, [{ type: ApproverType.User, id: "user-2" }])
  ]
};

const CHANGE_APPROVAL_REQUEST = { ...REQUESTER, ...IN_POLICY, id: "req-3", justification: null, steps: [] };

const CHANGE_REQUEST = {
  approvalRequestId: "req-3",
  folderId: "folder-1",
  commitMessage: "Rotate the Stripe key",
  bypassReason: "Production outage",
  mergedByFirstName: "Bob",
  mergedByLastName: "Admin",
  mergedByUsername: "bob@example.com",
  mergedByEmail: "bob@example.com"
};

const buildDeps = (
  rules: { action: string; subject: string }[] = [
    { action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.SecretApproval },
    { action: ProjectPermissionActions.Edit, subject: ProjectPermissionSub.SecretApproval }
  ],
  {
    policyType = ApprovalPolicyType.SecretAccess,
    requests = [
      ACCESS_REQUEST,
      { ...ACCESS_REQUEST, id: "req-2", requestData: {}, steps: [] },
      CHANGE_APPROVAL_REQUEST
    ],
    grants = [] as { requestId: string; bypassReason: string | null }[]
  } = {}
) => ({
  approvalReads: {
    listPoliciesByIds: async (ids: string[]) =>
      ids.includes(POLICY_ID)
        ? [{ id: POLICY_ID, name: "Prod policy", type: policyType, projectId: "proj-1", organizationId: "org-1" }]
        : [],
    listRequestsByIds: async (ids: string[]) => requests.filter((request) => ids.includes(request.id)),
    listGrantsByRequestIds: async (ids: string[]) => grants.filter((grant) => ids.includes(grant.requestId))
  } as never,
  secretApprovalPolicyAlertDAL: {
    findChangeRequestsByApprovalRequestIds: async (ids: string[]) =>
      [CHANGE_REQUEST].filter((change) => ids.includes(change.approvalRequestId))
  },
  folderDAL: {
    findSecretPathByFolderIds: async () => [{ id: "folder-1", path: "/payments", environmentSlug: "prod" }]
  } as never,
  secretsPermissionService: {
    getSecretsPermission: async () => ({
      permission: Permission.fromRules({ rules: rules as never }),
      folderGrants: FolderGrants.none()
    })
  } as never
});

const changeDeps = () => buildDeps(undefined, { policyType: ApprovalPolicyType.SecretChange });

describe("secretAccessPolicyAlertProviderFactory", () => {
  test("describes each readable access request and skips the rest", async () => {
    const targets = await secretAccessPolicyAlertProviderFactory(buildDeps()).findEventTargets({
      ...SCOPE,
      eventType: SecretAccessRequestEvent.Requested,
      targetIds: ["req-1", "req-2"]
    });

    expect(targets).toEqual([
      {
        requestId: "req-1",
        stepNumber: 1,
        policyName: "Prod policy",
        ...REQUESTER,
        environment: "prod",
        secretPath: "/payments",
        fields: [
          { label: "Duration", value: "4 hours" },
          { label: "Permissions", value: "read" },
          { label: "Justification", value: "Debugging incident 123" }
        ]
      }
    ]);
  });

  test("names the break-glass reason a request's grant recorded", async () => {
    const [target] = await secretAccessPolicyAlertProviderFactory(
      buildDeps(undefined, { grants: [{ requestId: "req-1", bypassReason: "Production outage" }] })
    ).findEventTargets({ ...SCOPE, eventType: SecretAccessRequestEvent.Bypassed, targetIds: ["req-1"] });

    expect(target.fields).toContainEqual({ label: "Break-Glass Reason", value: "Production outage" });
  });

  test("describes only requests of the alert's policy, project and organization", async () => {
    const elsewhere = [
      { ...ACCESS_REQUEST, id: "other-policy", policyId: "policy-2" },
      { ...ACCESS_REQUEST, id: "other-project", projectId: "proj-2" },
      { ...ACCESS_REQUEST, id: "other-org", organizationId: "org-2" }
    ];
    const targets = await secretAccessPolicyAlertProviderFactory(
      buildDeps(undefined, { requests: [ACCESS_REQUEST, ...elsewhere] })
    ).findEventTargets({
      ...SCOPE,
      eventType: SecretAccessRequestEvent.Requested,
      targetIds: ["req-1", ...elsewhere.map((request) => request.id)]
    });

    expect(targets.map((target) => target.requestId)).toEqual(["req-1"]);
  });

  test("never treats a change policy as an access policy", async () => {
    const provider = secretAccessPolicyAlertProviderFactory(changeDeps());

    await expect(
      provider.findEventTargets({ ...SCOPE, eventType: SecretAccessRequestEvent.Requested, targetIds: ["req-1"] })
    ).resolves.toEqual([]);
    await expect(provider.getResourceNames!({ orgId: "org-1", resourceIds: [POLICY_ID] })).resolves.toEqual(new Map());
  });

  test("reads an event without a step, as pods of the previous release emit, as step 1", async () => {
    const [target] = await secretAccessPolicyAlertProviderFactory(buildDeps()).findEventTargets({
      ...SCOPE,
      payload: {},
      eventType: SecretAccessRequestEvent.Requested,
      targetIds: ["req-1"]
    });
    expect(target.stepNumber).toBe(1);
  });

  test("refuses an event whose step isn't a step number", async () => {
    await expect(
      secretAccessPolicyAlertProviderFactory(buildDeps()).findEventTargets({
        ...SCOPE,
        payload: { stepNumber: 0 },
        eventType: SecretAccessRequestEvent.Requested,
        targetIds: ["req-1"]
      })
    ).rejects.toThrow("Unreadable");
  });

  test("sends a requested event to the step that started and any other event to every step's approvers", async () => {
    const provider = secretAccessPolicyAlertProviderFactory(buildDeps());
    const [target] = await provider.findEventTargets({
      ...SCOPE,
      eventType: SecretAccessRequestEvent.Requested,
      targetIds: ["req-1"]
    });

    await expect(
      provider.findApprovers!({ eventType: SecretAccessRequestEvent.Requested, targets: [target] })
    ).resolves.toEqual({ userIds: ["user-1"], groupIds: ["group-1"] });
    await expect(
      provider.findApprovers!({
        eventType: SecretAccessRequestEvent.Requested,
        targets: [{ ...target, stepNumber: 2 }]
      })
    ).resolves.toEqual({ userIds: ["user-2"], groupIds: [] });
    await expect(
      provider.findApprovers!({ eventType: SecretAccessRequestEvent.Bypassed, targets: [target] })
    ).resolves.toEqual({ userIds: ["user-1", "user-2"], groupIds: ["group-1"] });
  });

  test("names the approval step a request reached when the requested event fires again", async () => {
    const provider = secretAccessPolicyAlertProviderFactory(buildDeps());
    const [target] = await provider.findEventTargets({
      ...SCOPE,
      payload: { stepNumber: 2 },
      eventType: SecretAccessRequestEvent.Requested,
      targetIds: ["req-1"]
    });

    const payload = provider.buildPayload(
      {
        id: "alert-1",
        name: "Access requested alert",
        orgId: "org-1",
        projectId: "proj-1",
        resourceType: "secret.access-policy",
        resourceId: POLICY_ID,
        eventType: SecretAccessRequestEvent.Requested,
        condition: null
      },
      [target],
      "https://app.infisical.com/approvals"
    );
    expect(payload.summary).toBe("Alice Smith's request for access to '/payments' in 'prod' reached approval step 2");
  });

  test("lets anyone who can read the policy see its alerts, and only editors change them", async () => {
    const provider = secretAccessPolicyAlertProviderFactory(
      buildDeps([{ action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.SecretApproval }])
    );
    const input = { orgId: "org-1", projectId: "proj-1", resourceId: POLICY_ID, actor: {} as never };

    await expect(provider.assertPermission({ ...input, action: AlertPermissionAction.Read })).resolves.toBeUndefined();
    await expect(provider.assertPermission({ ...input, action: AlertPermissionAction.Create })).rejects.toThrow();
  });

  test("checks a channel test for a policy not created yet against the project alone", async () => {
    const input = { orgId: "org-1", projectId: "proj-1", resourceId: null, action: AlertPermissionAction.Edit };

    await expect(
      secretAccessPolicyAlertProviderFactory(buildDeps()).assertPermission({ ...input, actor: {} as never })
    ).resolves.toBeUndefined();
    await expect(
      secretAccessPolicyAlertProviderFactory(
        buildDeps([{ action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.SecretApproval }])
      ).assertPermission({ ...input, actor: {} as never })
    ).rejects.toThrow();
  });

  test("refuses a policy outside the alert's project", async () => {
    await expect(
      secretAccessPolicyAlertProviderFactory(buildDeps()).assertResourceInScope({
        orgId: "org-1",
        projectId: "proj-2",
        resourceId: POLICY_ID
      })
    ).rejects.toThrow(`Access policy with ID '${POLICY_ID}' not found`);
  });
});

describe("secretChangePolicyAlertProviderFactory", () => {
  test("describes a change request with its folder, message, bypass reason and who merged it", async () => {
    const provider = secretChangePolicyAlertProviderFactory(changeDeps());
    const targets = await provider.findEventTargets({
      ...SCOPE,
      eventType: SecretChangeRequestEvent.Bypassed,
      targetIds: ["req-3"]
    });

    expect(targets).toEqual([
      {
        requestId: "req-3",
        stepNumber: 1,
        policyName: "Prod policy",
        ...REQUESTER,
        environment: "prod",
        secretPath: "/payments",
        fields: [
          { label: "Message", value: "Rotate the Stripe key" },
          { label: "Merged By", value: "Bob Admin (bob@example.com)" },
          { label: "Bypass Reason", value: "Production outage" }
        ]
      }
    ]);

    const payload = provider.buildPayload(
      {
        id: "alert-1",
        name: "Merged without approval alert",
        orgId: "org-1",
        projectId: "proj-1",
        resourceType: "secret.change-policy",
        resourceId: POLICY_ID,
        eventType: SecretChangeRequestEvent.Bypassed,
        condition: null
      },
      targets,
      "https://app.infisical.com/approvals"
    );
    expect(payload.summary).toBe("Alice Smith's change request for '/payments' in 'prod' was merged without approval");
    expect(payload.items[0].url).toBe("https://app.infisical.com/approvals&requestId=req-3");
    expect(payload.items[0].fields?.[0]).toEqual({ label: "Requester", value: "Alice Smith (alice@example.com)" });

    const fromIdentity = provider.buildPayload(
      {
        id: "alert-2",
        name: "Change requested alert",
        orgId: "org-1",
        projectId: "proj-1",
        resourceType: "secret.change-policy",
        resourceId: POLICY_ID,
        eventType: SecretChangeRequestEvent.Requested,
        condition: null
      },
      [{ ...targets[0], requesterName: "ci-bot", requesterEmail: "" }],
      "https://app.infisical.com/approvals"
    );
    expect(fromIdentity.items[0].fields?.[0]).toEqual({ label: "Requester", value: "ci-bot" });
  });
});
