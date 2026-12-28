import { describe, expect, test, vi } from "vitest";

import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { ChatPostFailure, SlackDirectMessageReadiness } from "@app/domains/platform/workflow-integrations/ce/module";
import { FakeChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-chat-delivery-service";
import { FakeWorkflowIntegrationService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-workflow-integration-service";
import { slackIntegration } from "@app/domains/platform/workflow-integrations/ce/testing/workflow-integration-fixture";
import { ApproverType } from "@app/services/approval-policy/approval-policy-enums";

import { pamAccessRequestServiceFactory } from "./pam-access-request-service";

vi.mock("../pam/pam-permission", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pam/pam-permission")>()),
  verifyProductMembership: vi.fn(async () => undefined)
}));

const ORG_ID = "org-1";
const PROJECT_ID = "project-1";
const FOLDER_ID = "folder-1";

const arrange = () => {
  const integration = slackIntegration({ orgId: ORG_ID });
  const chatDeliveryService = new FakeChatDeliveryService();
  const users = [
    { id: "user-ada", email: "ada@example.com" },
    { id: "user-bob", email: "bob@example.com" }
  ];
  const service = pamAccessRequestServiceFactory({
    pamFolderDAL: { findById: vi.fn(async () => ({ id: FOLDER_ID, projectId: PROJECT_ID })) },
    pamAccessApprovalResource: { assertCanManagePolicy: vi.fn(), verifyPolicyActors: vi.fn() },
    userDAL: { find: vi.fn(async () => users) },
    userGroupMembershipDAL: { find: vi.fn(async () => [{ userId: "user-ada" }, { userId: "user-bob" }]) },
    workflowIntegrationService: new FakeWorkflowIntegrationService().add(integration),
    chatDeliveryService
  } as unknown as Parameters<typeof pamAccessRequestServiceFactory>[0]);
  const actor = actorContext({ principal: userPrincipal({ id: "admin-1" }), org: actorOrg({ id: ORG_ID }) });
  const matches = (approvers: { type: ApproverType; id: string }[]) =>
    service.getSlackApproverMatches({
      folderId: FOLDER_ID,
      projectId: PROJECT_ID,
      workflowIntegrationId: integration.id,
      approvers,
      actor
    } as never);
  return { matches, chatDeliveryService };
};

describe("pamAccessRequestService.getSlackApproverMatches", () => {
  test("should count the approvers Slack has an account for", async () => {
    // Setup
    const { matches, chatDeliveryService } = arrange();
    chatDeliveryService.addSlackMember("ada@example.com", "U-ada");

    // Action
    const result = await matches([
      { type: ApproverType.User, id: "user-ada" },
      { type: ApproverType.Group, id: "group-1" }
    ]);

    // Assert
    expect(result).toEqual({
      readiness: SlackDirectMessageReadiness.Ready,
      approvers: [
        { type: ApproverType.User, id: "user-ada", matched: 1, total: 1, checked: true },
        { type: ApproverType.Group, id: "group-1", matched: 1, total: 2, checked: true }
      ]
    });
  });

  test("should check nothing when the integration needs reconnecting", async () => {
    // Setup
    const { matches, chatDeliveryService } = arrange();
    chatDeliveryService.setSlackDirectMessageReadiness(SlackDirectMessageReadiness.InstanceNotConfigured);

    // Action
    const result = await matches([{ type: ApproverType.User, id: "user-ada" }]);

    // Assert
    expect(result.readiness).toBe(SlackDirectMessageReadiness.InstanceNotConfigured);
    expect(chatDeliveryService.lookups).toEqual([]);
  });

  test("should ask for a reconnect when Slack rejects the bot token", async () => {
    // Setup
    const { matches, chatDeliveryService } = arrange();
    chatDeliveryService.refuseSlackLookups({ failure: ChatPostFailure.AuthRejected, providerError: "token_revoked" });

    // Action
    const result = await matches([{ type: ApproverType.User, id: "user-ada" }]);

    // Assert
    expect(result.readiness).toBe(SlackDirectMessageReadiness.NeedsReconnect);
  });

  test("should mark approvers unchecked when Slack stops answering partway", async () => {
    // Setup
    const { matches, chatDeliveryService } = arrange();
    chatDeliveryService.refuseSlackLookups({ failure: ChatPostFailure.RateLimited });

    // Action
    const result = await matches([{ type: ApproverType.User, id: "user-ada" }]);

    // Assert
    expect(result).toEqual({
      readiness: SlackDirectMessageReadiness.Ready,
      approvers: [{ type: ApproverType.User, id: "user-ada", matched: 0, total: 1, checked: false }]
    });
  });
});
