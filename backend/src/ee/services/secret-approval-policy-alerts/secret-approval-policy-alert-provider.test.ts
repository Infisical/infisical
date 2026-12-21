import { vi } from "vitest";

import { Permission } from "@app/domains/platform/access-control/ce/module";
import { AlertPermissionAction } from "@app/domains/platform/alerting/ce/module";
import { ProjectPermissionActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { FolderGrants } from "@app/domains/secrets-manager/secrets/ce/module";
import { SecretAccessRequestEvent } from "@app/ee/services/access-approval-request/access-approval-request-events";
import { SecretChangeRequestEvent } from "@app/ee/services/secret-change-request/secret-change-request-events";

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

const ACCESS_REQUEST = {
  ...REQUESTER,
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
  bypassReason: null
};

// req-1 has two steps: a user and a group approve the first, another user the second.
const STEP_APPROVERS = [
  { requestId: "req-1", stepNumber: 1, userId: "user-1", groupId: null },
  { requestId: "req-1", stepNumber: 1, userId: null, groupId: "group-1" },
  { requestId: "req-1", stepNumber: 2, userId: "user-2", groupId: null }
];

const CHANGE_REQUEST = {
  ...REQUESTER,
  id: "req-3",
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
  ]
) => ({
  secretApprovalPolicyAlertDAL: {
    findPoliciesByIds: async (ids: string[]) =>
      ids.includes(POLICY_ID)
        ? [{ id: POLICY_ID, name: "Prod policy", projectId: "proj-1", organizationId: "org-1" }]
        : [],
    findAccessRequestsByIds: async () => [ACCESS_REQUEST, { ...ACCESS_REQUEST, id: "req-2", requestData: {} }],
    findChangeRequestsByIds: async () => [CHANGE_REQUEST],
    findStepApprovers: async () => STEP_APPROVERS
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
    const provider = secretChangePolicyAlertProviderFactory(buildDeps());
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
