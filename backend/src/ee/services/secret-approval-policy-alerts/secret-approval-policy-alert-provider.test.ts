import { vi } from "vitest";

import { Permission } from "@app/domains/platform/access-control/ce/module";
import { ProjectPermissionActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { FolderGrants } from "@app/domains/secrets-manager/secrets/ce/module";
import { SecretAccessRequestEvent } from "@app/ee/services/access-approval-request/access-approval-request-events";
import { SecretChangeRequestEvent } from "@app/ee/services/secret-change-request/secret-change-request-events";

import { AlertPermissionAction } from "@app/domains/platform/alerting/ce/module";
import {
  secretAccessPolicyAlertProviderFactory,
  secretChangePolicyAlertProviderFactory
} from "./secret-approval-policy-alert-provider";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ SITE_URL: "https://app.infisical.com" })
}));

const POLICY_ID = "6f1c2a52-6a8e-4b0e-9d4f-0c7a5d3e8b11";
const SCOPE = { orgId: "org-1", projectId: "proj-1", resourceId: POLICY_ID, condition: null, payload: {} };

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

const CHANGE_REQUEST = {
  ...REQUESTER,
  id: "req-3",
  folderId: "folder-1",
  commitMessage: "Rotate the Stripe key",
  bypassReason: "Production outage"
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
    findChangeRequestsByIds: async () => [CHANGE_REQUEST]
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
        policyName: "Prod policy",
        ...REQUESTER,
        environment: "prod",
        secretPath: "/payments",
        fields: [
          { label: "Duration", value: "4 hours" },
          { label: "Justification", value: "Debugging incident 123" }
        ]
      }
    ]);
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
  test("describes a change request with its folder, message and bypass reason", async () => {
    const provider = secretChangePolicyAlertProviderFactory(buildDeps());
    const targets = await provider.findEventTargets({
      ...SCOPE,
      eventType: SecretChangeRequestEvent.Bypassed,
      targetIds: ["req-3"]
    });

    expect(targets).toEqual([
      {
        requestId: "req-3",
        policyName: "Prod policy",
        ...REQUESTER,
        environment: "prod",
        secretPath: "/payments",
        fields: [
          { label: "Message", value: "Rotate the Stripe key" },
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
