import { randomUUID } from "node:crypto";

import { ProjectType } from "@app/db/schemas";
import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { TEvent } from "@app/domains/platform/events/ce/module";

import { DelegatedApprovalPolicy } from "../models/delegated-approval-policy";
import { DelegatedApprovalRequest } from "../models/delegated-approval-request";
import { DelegatedApprovalPolicyType } from "../models/delegated-enums";
import { ApprovalPolicyType } from "../models/enums";
import { DELEGATED_APPROVAL_DISPATCH_REQUESTED_EVENT } from "../services/helpers/delegated-approval-events";
import { buildApprovals } from "./build-approvals";
import { FakeApprovalType } from "./fake-approval-type";

type TScenarioOptions = {
  requesterId?: string;
  expiresAt?: Date | null;
  // The approval request was opened at this time, for one that has already expired.
  openedAt?: Date;
  withDelegatedPolicy?: boolean;
};

// buildApprovals with a secret access type registered, whose requests all ask for the same permissions unless a test
// replaces buildDelegatedDispatchDetails, and a seeder for a secret access request a ServiceNow
// connection reviews: its policy, project, connection, delegated policy and delegated request.
export const buildDelegatedApprovals = (options: Parameters<typeof buildApprovals>[0] = {}) => {
  const secretAccess = new FakeApprovalType(ApprovalPolicyType.SecretAccess);
  secretAccess.buildDelegatedDispatchDetails = () => ({
    policyType: ApprovalPolicyType.SecretAccess,
    environment: "dev",
    secretPath: "/",
    permissions: ["secrets: read"],
    isTemporary: false,
    temporaryRange: null
  });
  const built = buildApprovals({ ...options, types: [secretAccess] });
  const { stores } = built;

  const seedScenario = async ({
    requesterId = randomUUID(),
    expiresAt = null,
    openedAt,
    withDelegatedPolicy = true
  }: TScenarioOptions = {}) => {
    const policy = await built.seed.policy({ type: ApprovalPolicyType.SecretAccess, steps: [] });
    built.projects.rows.set(policy.projectId, {
      id: policy.projectId,
      name: "Payments",
      slug: `payments-${policy.projectId.slice(0, 8)}`,
      orgId: policy.organizationId,
      type: ProjectType.SecretManager
    });
    const connection = built.connections.add({
      id: randomUUID(),
      orgId: policy.organizationId,
      app: AppConnectionProvider.ServiceNow
    });
    const delegatedPolicy = withDelegatedPolicy
      ? await stores.delegatedApprovalPolicyStore.create(
          DelegatedApprovalPolicy.create({
            policyId: policy.id,
            type: DelegatedApprovalPolicyType.ServiceNow,
            connectionId: connection.id
          })
        )
      : null;
    const approvalRequest = await built.seed.request(policy, { requesterId, expiresAt, now: openedAt });
    const delegatedRequest = await stores.delegatedApprovalRequestStore.create(
      DelegatedApprovalRequest.create({
        requestId: approvalRequest.id,
        providerType: DelegatedApprovalPolicyType.ServiceNow
      })
    );
    return { policy, approvalRequest, delegatedPolicy, delegatedRequest, connection };
  };

  const dispatchEvent = (
    delegatedRequest: Pick<DelegatedApprovalRequest, "id" | "dispatchEventId">,
    overrides: Partial<TEvent> = {}
  ): TEvent => ({
    specversion: "1.0",
    id: delegatedRequest.dispatchEventId,
    source: "urn:infisical:delegated-approval",
    type: DELEGATED_APPROVAL_DISPATCH_REQUESTED_EVENT,
    time: new Date().toISOString(),
    data: { delegatedRequestId: delegatedRequest.id },
    isFinalAttempt: false,
    ...overrides
  });

  const readDelegated = async (id: string) => (await stores.delegatedApprovalRequestStore.findById(id))?.toJSON();

  const readApproval = async (id: string) => (await stores.approvalRequestStore.findById(id))?.toJSON();

  return { ...built, secretAccess, seedScenario, dispatchEvent, readDelegated, readApproval };
};
