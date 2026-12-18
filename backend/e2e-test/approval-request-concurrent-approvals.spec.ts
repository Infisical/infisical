import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { OrgMembershipRole, TableName } from "@app/db/schemas";
import { FakeActorAuditConfig } from "@app/domains/lib/actor-context/testing/fake-actor-audit-config";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import {
  ApprovalNotificationEvent,
  ApprovalPolicyType,
  ApprovalRequestStatus,
  ApprovalsModule,
  ApproverType,
  TApprovalActor
} from "@app/domains/platform/approvals/ce/module";
import { FakeApprovalNotifier } from "@app/domains/platform/approvals/ce/testing/fake-approval-notifier";
import { FakeApprovalSlackDecisionPorts } from "@app/domains/platform/approvals/ce/testing/fake-approval-slack-decision-ports";
import { FakeApprovalType } from "@app/domains/platform/approvals/ce/testing/fake-approval-type";
import { FakeApproverDirectory } from "@app/domains/platform/approvals/ce/testing/fake-approver-directory";
import { FakeAutoApprovalService } from "@app/domains/platform/approvals/ce/testing/fake-auto-approval-service";
import { FakeDelegatedApprovalLegacyPorts } from "@app/domains/platform/approvals/ce/testing/fake-delegated-approval-legacy-ports";
import { FakeDelegatedConnections } from "@app/domains/platform/approvals/ce/testing/fake-delegated-connections";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { FakeGatewayConnectionService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-connection-service";
import { FakeGatewayRoutingService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-routing-service";
import { FakeInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/testing/fake-in-app-notification-service";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { FakeProjectsService } from "@app/domains/platform/projects/ce/testing/fake-projects-service";
import { FakeChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-chat-delivery-service";
import { FakeWorkflowIntegrationService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-workflow-integration-service";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";

import { createIsolatedOrgAndProject } from "./testUtils/fixtures";
import { pollUntil } from "./testUtils/poll";
import { addUserMembership, createUser, deleteUsers } from "./testUtils/users";

const asApprover = (userId: string, orgId: string): TApprovalActor => ({
  audit: new FakeActorAuditConfig(),
  id: userId,
  type: ActorType.USER,
  authMethod: AuthMethod.EMAIL,
  orgId,
  principal: {
    type: ActorType.USER,
    id: userId,
    username: userId,
    email: null,
    authMethod: AuthMethod.EMAIL,
    isSuperAdmin: false
  },
  org: {
    id: orgId,
    name: orgId,
    rootOrgId: orgId,
    parentOrgId: orgId,
    shouldUseNewPrivilegeSystem: true,
    ssoPolicy: { authEnforced: false, googleSsoAuthEnforced: false, bypassOrgAuthEnabled: false }
  }
});

// Resolves once a query on approval_requests waits on another backend's lock.
const waitUntilARequestLockIsAwaited = () =>
  pollUntil({
    describe: "an approval waiting on the request's row lock",
    read: async () => {
      const { rows } = await testDb.raw(
        "select count(*)::int as waiting from pg_stat_activity where cardinality(pg_blocking_pids(pid)) > 0 and query ilike '%approval_requests%'"
      );
      return rows[0].waiting as number;
    },
    done: (waiting) => waiting > 0,
    timeoutMs: 5_000
  });

// The real Approvals module on the test database, with a stand-in certificate-request type that records each
// post-approval run and a notifier that records each notice, so the test can count them. inLock runs inside the
// approval's transaction once it holds the request's row lock, at the approver re-check.
const buildApprovals = (type: FakeApprovalType, notifier: FakeApprovalNotifier, inLock?: () => Promise<void>) => {
  const directory = new FakeApproverDirectory();
  const orgPermissionService = new FakeOrgPermissionService();
  orgPermissionService.getOrgPermission = async ({ actor, orgId }) => {
    if (orgId && orgId !== actor.org.id) throw new PermissionDeniedError({ message: "Not a member" });
    return {} as never;
  };
  const membershipService = inLock
    ? {
        ...directory.membershipService,
        within: (tx: Parameters<typeof directory.membershipService.within>[0]) => {
          const inner = directory.membershipService.within(tx);
          return {
            ...inner,
            findUserGroupsInOrg: async (args: { orgId: string; userId: string }) => {
              await inLock();
              return inner.findUserGroupsInOrg(args);
            }
          } as typeof inner;
        }
      }
    : directory.membershipService;

  const approvals = new ApprovalsModule({
    db: testDb,
    eventEmitterService: new FakeEventEmitterService(),
    orgPermissionService,
    projectPermissionService: {
      getProjectPermission: async () => {
        throw new Error("The certificate-request stand-in gates every check itself");
      }
    },
    groupService: directory.groupService,
    groupMemberService: directory.groupMemberService,
    membershipService,
    userService: directory.userService,
    projectsService: new FakeProjectsService(),
    connectionAccessService: new FakeDelegatedConnections(),
    gatewayConnectionService: new FakeGatewayConnectionService(),
    gatewayRoutingService: new FakeGatewayRoutingService(),
    kmsDataKeyService: new FakeKmsCore().kmsDataKeyService,
    organizationsService: new FakeOrganizationsService(),
    workflowIntegrationService: new FakeWorkflowIntegrationService(),
    chatDeliveryService: new FakeChatDeliveryService(),
    inAppNotificationService: new FakeInAppNotificationService(),
    mailer: new FakeMailer(),
    isSmtpConfigured: false,
    notificationService: notifier,
    alertProviderRegistry: { get: () => undefined, messageClosingKeys: () => new Set<string>() },
    blocklist: { findBlock: () => null },
    autoApprovalService: new FakeAutoApprovalService()
  });
  approvals.registerLegacyPorts({
    aiJudge: {
      getOrgAiModel: async () => null,
      runJudge: async () => {
        throw new Error("No AI judge in this test");
      }
    },
    devicePostureJudge: () => ({ checks: [], error: "No device posture judge in this test" }),
    delegatedApproval: new FakeDelegatedApprovalLegacyPorts(),
    slackDecisions: new FakeApprovalSlackDecisionPorts()
  });
  approvals.registerType(type);
  approvals.start();
  return approvals;
};

const setUp = async (requiredApprovals: number) => {
  const fixture = await createIsolatedOrgAndProject("approval-race");
  const requester = await createUser("requester");
  const approverA = await createUser("approver-a");
  const approverB = await createUser("approver-b");
  await addUserMembership({ userId: requester.userId, orgId: fixture.orgId, role: OrgMembershipRole.Member });

  const [policy] = await testDb(TableName.ApprovalPolicies)
    .insert({
      projectId: fixture.projectId,
      organizationId: fixture.orgId,
      type: ApprovalPolicyType.CertRequest,
      name: "two approvers",
      conditions: JSON.stringify({ version: 1, conditions: [] }),
      constraints: JSON.stringify({ version: 1, constraints: {} })
    })
    .returning("id");

  const policyId = (policy as { id: string }).id;
  const { request } = await buildApprovals(
    new FakeApprovalType(ApprovalPolicyType.CertRequest),
    new FakeApprovalNotifier()
  ).approvalRequestService.createRequestFromPolicy({
    projectId: fixture.projectId,
    organizationId: fixture.orgId,
    policy: {
      id: policyId,
      type: ApprovalPolicyType.CertRequest,
      scopeType: null,
      scopeId: null,
      steps: [
        {
          name: null,
          notifyApprovers: null,
          requiredApprovals,
          approvers: [
            { type: ApproverType.User, id: approverA.userId },
            { type: ApproverType.User, id: approverB.userId }
          ]
        }
      ]
    },
    requestData: {
      profileId: randomUUID(),
      profileName: "web-servers",
      certificateRequestId: randomUUID(),
      certificateRequest: { commonName: "app.example.com", validity: { ttl: "30d" } }
    },
    requesterUserId: requester.userId,
    requesterName: "requester",
    requesterEmail: requester.username,
    skipApproverNotification: true
  });

  return {
    fixture,
    requestId: request.id,
    requesterId: requester.userId,
    approverA: asApprover(approverA.userId, fixture.orgId),
    approverB: asApprover(approverB.userId, fixture.orgId),
    approverName: (userId?: string) =>
      ({ [approverA.userId]: "approver A", [approverB.userId]: "approver B" })[userId ?? ""] ?? userId,
    userIds: [requester.userId, approverA.userId, approverB.userId]
  };
};

const approvedNotices = (notifier: FakeApprovalNotifier, requestId: string) =>
  notifier.eventsFor(requestId).filter((event) => event === ApprovalNotificationEvent.Approved).length;

const routineRunsBy = (type: FakeApprovalType) =>
  type.calls.flatMap((call) => (call.hook === "postApprovalRoutine" ? [call.actorId] : []));

describe("approving a certificate request", () => {
  let ctx: Awaited<ReturnType<typeof setUp>>;

  afterEach(async () => {
    await ctx.fixture.cleanup();
    await deleteUsers(ctx.userIds);
  });

  describe("when one approval completes it", () => {
    beforeEach(async () => {
      ctx = await setUp(1);
    });

    test("runs the post-approval routine and tells the requester once", async () => {
      const type = new FakeApprovalType(ApprovalPolicyType.CertRequest);
      const notifier = new FakeApprovalNotifier();

      const { request } = await buildApprovals(type, notifier).approvalDecisionService.approveRequest(
        ctx.requestId,
        {},
        ctx.approverA,
        ApprovalPolicyType.CertRequest
      );

      expect(request.status).toBe(ApprovalRequestStatus.Approved);
      expect(routineRunsBy(type).map(ctx.approverName)).toEqual(["approver A"]);
      expect(approvedNotices(notifier, ctx.requestId)).toBe(1);
    });
  });

  describe("when the second of two required approvals lands while the first is still finishing", () => {
    beforeEach(async () => {
      ctx = await setUp(2);
    });

    // A holds the request's row lock until B's approval is waiting on it. B read the request before A recorded
    // anything, so it expected to leave the request pending; under the lock it sees A's approval, completes the
    // request, and has to retry to prepare the grant. The timeout sits above the lock wait's 5s.
    test("runs the post-approval routine and tells the requester once, for the approval that completed it", async () => {
      const type = new FakeApprovalType(ApprovalPolicyType.CertRequest);
      const notifier = new FakeApprovalNotifier();
      const forB = buildApprovals(type, notifier);
      let approvalB: Promise<unknown> = Promise.resolve();
      let started = false;
      const forA = buildApprovals(type, notifier, async () => {
        if (started) return;
        started = true;
        approvalB = forB.approvalDecisionService.approveRequest(
          ctx.requestId,
          {},
          ctx.approverB,
          ApprovalPolicyType.CertRequest
        );
        // B can only finish before it blocks by failing, so stop waiting then rather than time out.
        await Promise.race([waitUntilARequestLockIsAwaited(), approvalB.catch(() => undefined)]);
      });

      const approvalA = forA.approvalDecisionService.approveRequest(
        ctx.requestId,
        {},
        ctx.approverA,
        ApprovalPolicyType.CertRequest
      );
      await Promise.allSettled([approvalA]);
      await approvalB;
      await approvalA;

      const stored = await testDb(TableName.ApprovalRequests).where({ id: ctx.requestId }).first();
      expect(stored?.status).toBe(ApprovalRequestStatus.Approved);
      expect(routineRunsBy(type).map(ctx.approverName)).toEqual(["approver B"]);
      expect(approvedNotices(notifier, ctx.requestId)).toBe(1);
    }, 15_000);
  });
});
