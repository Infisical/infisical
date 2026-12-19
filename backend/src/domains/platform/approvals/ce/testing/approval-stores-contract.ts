import { randomBytes, randomUUID } from "node:crypto";

import { ReadFrom } from "@app/domains/lib/data-access";

import { ApprovalGrant } from "../models/approval-grant";
import { ApprovalPolicy } from "../models/approval-policy";
import { ApprovalRequest } from "../models/approval-request";
import { ApprovalSlackMessage } from "../models/approval-slack-message";
import { DelegatedApprovalPolicy } from "../models/delegated-approval-policy";
import { DelegatedApprovalRequest } from "../models/delegated-approval-request";
import { DelegatedApprovalPolicyType } from "../models/delegated-enums";
import {
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApproverType
} from "../models/enums";
import { Requester } from "../models/requester";
import {
  TApprovalGrantStore,
  TApprovalPolicyStore,
  TApprovalRequestStore,
  TApprovalSlackMessageStore,
  TDelegatedApprovalPolicyStore,
  TDelegatedApprovalRequestStore
} from "../services/dependencies";

export type TApprovalStoresHarness = {
  policies: TApprovalPolicyStore;
  requests: TApprovalRequestStore;
  grants: TApprovalGrantStore;
  delegatedPolicies: TDelegatedApprovalPolicyStore;
  delegatedRequests: TDelegatedApprovalRequestStore;
  slackMessages: TApprovalSlackMessageStore;
  newProject: () => Promise<{ orgId: string; projectId: string }>;
  newUserId: () => Promise<string>;
  // A ServiceNow connection and a Slack integration in the org, for a delegated approver and a DM to point at.
  newConnectionId: (orgId: string) => Promise<string>;
  newSlackIntegrationId: (orgId: string) => Promise<string>;
};

const primary = { readFrom: ReadFrom.Primary };

// Shared contract for the policy, request and grant stores, run against both Postgres and the in-memory stores.
export const describeApprovalStoresContract = (name: string, setup: () => Promise<TApprovalStoresHarness>) => {
  describe(`${name} approval stores contract`, () => {
    const scenario = async () => {
      const harness = await setup();
      const project = await harness.newProject();
      const [approverId, requesterId] = [await harness.newUserId(), await harness.newUserId()];
      const createPolicy = (scope: { scopeType: ApprovalPolicyScope; scopeId: string } | null = null) =>
        harness.policies.create(
          ApprovalPolicy.create({
            projectId: project.projectId,
            organizationId: project.orgId,
            type: ApprovalPolicyType.SecretAccess,
            name: `Prod ${randomUUID()}`,
            conditions: {},
            constraints: {},
            steps: [
              {
                name: null,
                requiredApprovals: 1,
                notifyApprovers: false,
                approvers: [{ type: ApproverType.User, id: approverId }]
              }
            ],
            scopeType: scope?.scopeType ?? null,
            scopeId: scope?.scopeId ?? null
          })
        );
      const requestInput = (policy: ApprovalPolicy) => ({
        projectId: project.projectId,
        organizationId: project.orgId,
        policy: {
          id: policy.id,
          type: policy.type,
          scopeType: policy.scopeType,
          scopeId: policy.scopeId,
          steps: policy.snapshotSteps()
        },
        requester: Requester.user(requesterId, { name: "Rae", email: "rae@example.com" }),
        payload: {}
      });
      const createRequest = (policy: ApprovalPolicy) =>
        harness.requests.create(ApprovalRequest.open(requestInput(policy)));
      const createRevisableRequest = (policy: ApprovalPolicy) =>
        harness.requests.create(ApprovalRequest.openForRevision(requestInput(policy)));
      const createGrant = (request: ApprovalRequest) =>
        harness.grants.create(ApprovalGrant.issue({ attributes: {}, expiresAt: null }, request));
      return {
        ...harness,
        project,
        approverId,
        requesterId,
        createPolicy,
        createRequest,
        createRevisableRequest,
        createGrant
      };
    };

    test("should count the policies of the given types in the given projects, leaving out the excluded scope", async () => {
      // Setup
      const { policies, project, newProject } = await scenario();
      const other = await newProject();
      const save = (
        type: ApprovalPolicyType,
        inProject: { orgId: string; projectId: string },
        scopeType: ApprovalPolicyScope | null = null
      ) =>
        policies.create(
          ApprovalPolicy.create({
            projectId: inProject.projectId,
            organizationId: inProject.orgId,
            type,
            name: `Policy ${randomUUID()}`,
            conditions: {},
            constraints: {},
            steps: [],
            scopeType,
            scopeId: scopeType ? randomUUID() : null
          })
        );
      await save(ApprovalPolicyType.CertRequest, project);
      await save(ApprovalPolicyType.CertCodeSigning, project, ApprovalPolicyScope.Signer);
      await save(ApprovalPolicyType.CertRevocation, project, ApprovalPolicyScope.PkiApplication);
      await save(ApprovalPolicyType.SecretAccess, project);
      await save(ApprovalPolicyType.CertRequest, other);
      const types = [
        ApprovalPolicyType.CertRequest,
        ApprovalPolicyType.CertRevocation,
        ApprovalPolicyType.CertCodeSigning
      ];

      // Action
      const counted = await policies.countInProjects(
        { types, projectIds: [project.projectId], excludeScopeType: ApprovalPolicyScope.Signer },
        primary
      );
      const inNoProject = await policies.countInProjects({ types, projectIds: [] }, primary);

      // Assert
      expect(counted).toBe(2);
      expect(inNoProject).toBe(0);
    });

    test("should list only the active grants of the policy's requests", async () => {
      // Setup
      const { grants, createPolicy, createRequest, createGrant } = await scenario();
      const [policy, otherPolicy] = [await createPolicy(), await createPolicy()];
      const active = await createGrant(await createRequest(policy));
      const revoked = await createGrant(await createRequest(policy));
      revoked.revoke(null, null);
      await grants.save(revoked);
      await createGrant(await createRequest(otherPolicy));

      // Action
      const listed = await grants.listActiveByPolicy(policy.id, primary);

      // Assert
      expect(listed.map((grant) => grant.id)).toEqual([active.id]);
    });

    test("should find a record only in an approved request of the same policy, by stable id or record id", async () => {
      // Setup
      const { requests, project, requesterId, createPolicy, createRevisableRequest } = await scenario();
      const [policy, otherPolicy] = [await createPolicy(), await createPolicy()];
      const evidence = (stableId: string, id: string) => ({
        approvedByRuleId: "rule-1",
        inputs: [{ connectionId: "jira-connection", subject: "jira-ticket", stableId, id }]
      });
      const approvedLinking = (linkedPolicy: ApprovalPolicy, stableId: string, id: string) =>
        requests.create(
          ApprovalRequest.openApproved({
            projectId: project.projectId,
            organizationId: project.orgId,
            policy: {
              id: linkedPolicy.id,
              type: linkedPolicy.type,
              scopeType: linkedPolicy.scopeType,
              scopeId: linkedPolicy.scopeId,
              steps: linkedPolicy.snapshotSteps()
            },
            requester: Requester.user(requesterId, { name: "Rae", email: "rae@example.com" }),
            payload: {},
            autoApprovalEvidence: evidence(stableId, id)
          })
        );
      await approvedLinking(policy, "10001", "PROJ-1");
      await approvedLinking(otherPolicy, "10002", "PROJ-2");
      const open = await createRevisableRequest(policy);
      open.recordAutoApproval(evidence("10003", "PROJ-3"));
      await requests.save(open);
      const linked = (stableId: string, recordId: string, connectionId = "jira-connection") =>
        requests.hasApprovedRequestLinkingRecord(
          { policyId: policy.id, connectionId, subject: "jira-ticket", stableId, recordId },
          primary
        );

      // Action
      const found = await Promise.all([
        linked("10001", "renamed"),
        linked("moved", "PROJ-1"),
        linked("10002", "PROJ-2"),
        linked("10003", "PROJ-3"),
        linked("10001", "PROJ-1", "other-connection")
      ]);

      // Assert
      expect(found).toEqual([true, true, false, false, false]);
    });

    test("should record a revisable review without moving the request's updatedAt", async () => {
      // Setup
      const { requests, approverId, createPolicy, createRevisableRequest } = await scenario();
      const opened = await createRevisableRequest(await createPolicy());
      const before = (await requests.findById(opened.id, primary))!;
      before.review(approverId, ApprovalRequestApprovalDecision.Approved, "ok");

      // Action
      const saved = await requests.save(before);

      // Assert
      expect(saved.updatedAt.getTime()).toBe(before.updatedAt.getTime());
      expect(saved.steps[0].approvals).toHaveLength(1);
    });

    test("should delete a policy's delegated approver with the policy", async () => {
      // Setup
      const { policies, delegatedPolicies, project, newConnectionId, createPolicy } = await scenario();
      const policy = await createPolicy();
      await delegatedPolicies.create(
        DelegatedApprovalPolicy.create({
          policyId: policy.id,
          type: DelegatedApprovalPolicyType.ServiceNow,
          connectionId: await newConnectionId(project.orgId)
        })
      );

      // Action
      await policies.deleteById(policy.id);

      // Assert
      expect(await delegatedPolicies.findByPolicyId(policy.id, primary)).toBeNull();
    });

    test("should delete a scope's delegated requests and Slack DMs with its requests", async () => {
      // Setup
      const harness = await scenario();
      const { requests, delegatedRequests, slackMessages, project, approverId } = harness;
      const scope = { scopeType: ApprovalPolicyScope.Signer, scopeId: randomUUID() };
      const request = await harness.createRequest(await harness.createPolicy(scope));
      const delegated = await delegatedRequests.create(
        DelegatedApprovalRequest.create({
          requestId: request.id,
          providerType: DelegatedApprovalPolicyType.ServiceNow
        })
      );
      const message = ApprovalSlackMessage.create({
        id: randomUUID(),
        orgId: project.orgId,
        approvalRequestId: request.id,
        userId: approverId,
        workflowIntegrationId: await harness.newSlackIntegrationId(project.orgId),
        slackUserId: "U1",
        slackChannelId: "DU1",
        messageTs: `${Date.now()}.000001`,
        encryptedMessage: randomBytes(24)
      });
      await slackMessages.create(message);

      // Action
      await requests.deleteInScope(scope);

      // Assert
      expect(await delegatedRequests.findById(delegated.id, primary)).toBeNull();
      expect(await slackMessages.findById(message.id, primary)).toBeNull();
    });
  });
};
