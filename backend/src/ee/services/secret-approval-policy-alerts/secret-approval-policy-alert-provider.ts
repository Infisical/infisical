import { z } from "zod";

import { ReadFrom } from "@app/domains/lib/data-access";
import {
  AlertPermissionAction,
  AlertTriggerType,
  parseAlertEventPayload,
  TAlertApprovers,
  TAlertContext,
  TAlertPayload,
  TAlertPermissionInput,
  TAlertSeverity,
  TEventAlertProvider,
  TFindEventTargetsInput
} from "@app/domains/platform/alerting/ce/module";
import { ApproverType, TApprovalReads, TApprovalRequestView } from "@app/domains/platform/approvals/ce/module";
import { ProjectPermissionActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import {
  SECRET_ACCESS_POLICY_RESOURCE_TYPE,
  SecretAccessRequestEvent
} from "@app/ee/services/access-approval-request/access-approval-request-events";
import {
  readRequestedActions,
  readRequestedScope
} from "@app/ee/services/access-approval-request/access-approval-request-fns";
import {
  SECRET_CHANGE_POLICY_RESOURCE_TYPE,
  SecretChangeRequestEvent
} from "@app/ee/services/secret-change-request/secret-change-request-events";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { formatDuration } from "@app/lib/ms";
import { ApprovalPolicyType } from "@app/services/approval-policy/approval-policy-enums";
import { parseSecretAccessRequestData } from "@app/services/approval-policy/secret-access/secret-access-policy-fns";
import { TSecretFolderDALFactory } from "@app/services/secret-folder/secret-folder-dal";

import { TSecretApprovalPolicyAlertDALFactory } from "./secret-approval-policy-alert-dal";

const EventConditionSchema = z.object({}).strict().nullish();

// Every request event names the request's step. The requested event fires again as each later step starts.
// Pods of the previous release name no step during a rolling deploy, and sent that event only for a new request.
const RequestEventPayloadSchema = z.object({ stepNumber: z.number().int().min(1).default(1) });

export type TApprovalRequestTarget = {
  requestId: string;
  stepNumber: number;
  policyName: string;
  requesterName: string;
  requesterEmail: string;
  environment: string;
  secretPath: string;
  fields: { label: string; value: string }[];
};

type TEventConfig = {
  label: string;
  severity: TAlertSeverity;
  describe: (target: TApprovalRequestTarget) => string;
};

type TPolicyAlertConfig = {
  policyType: ApprovalPolicyType;
  resourceType: string;
  requestedEvent: string;
  policyLabel: string;
  resourceKind: string;
  approvalsTab: string;
  events: Record<string, TEventConfig>;
  findTargets: (
    input: TFindEventTargetsInput & { projectId: string },
    policy: { id: string; name: string }
  ) => Promise<Omit<TApprovalRequestTarget, "stepNumber">[]>;
};

export type TSecretApprovalPolicyAlertProviderDep = {
  approvalReads: Pick<TApprovalReads, "listPoliciesByIds" | "listRequestsByIds" | "listGrantsByRequestIds">;
  secretApprovalPolicyAlertDAL: Pick<TSecretApprovalPolicyAlertDALFactory, "findChangeRequestsByApprovalRequestIds">;
  secretsPermissionService: TSecretsPermissionService;
  folderDAL: Pick<TSecretFolderDALFactory, "findSecretPathByFolderIds">;
};

const where = (target: TApprovalRequestTarget) => `'${target.secretPath}' in '${target.environment}'`;

// Reads the primary: a request commits with its event, and an empty read on the event path is terminal.
const primary = { readFrom: ReadFrom.Primary };

const findPoliciesByIds = async (
  approvalReads: TSecretApprovalPolicyAlertProviderDep["approvalReads"],
  policyIds: string[],
  policyType: ApprovalPolicyType
) =>
  policyIds.length === 0
    ? []
    : (await approvalReads.listPoliciesByIds(policyIds, primary)).filter((policy) => policy.type === policyType);

const findPolicyRequests = async (
  approvalReads: TSecretApprovalPolicyAlertProviderDep["approvalReads"],
  scope: { orgId: string; projectId: string; policyId: string; requestIds: string[] }
): Promise<TApprovalRequestView[]> =>
  scope.requestIds.length === 0
    ? []
    : (await approvalReads.listRequestsByIds(scope.requestIds, primary)).filter(
        (request) =>
          request.organizationId === scope.orgId &&
          request.projectId === scope.projectId &&
          request.policyId === scope.policyId
      );

const secretApprovalPolicyAlertProviderFactory = (
  config: TPolicyAlertConfig,
  { approvalReads, secretsPermissionService }: TSecretApprovalPolicyAlertProviderDep
): TEventAlertProvider<TApprovalRequestTarget> => {
  const $findPolicy = async (policyId: string) => {
    const [policy] = await findPoliciesByIds(approvalReads, [policyId], config.policyType);
    return policy;
  };

  const findEventTargets = async (input: TFindEventTargetsInput): Promise<TApprovalRequestTarget[]> => {
    if (!input.projectId || !input.resourceId) return [];
    EventConditionSchema.parse(input.condition);

    const { stepNumber } = parseAlertEventPayload(RequestEventPayloadSchema, input.eventType, input.payload);
    const policy = await $findPolicy(input.resourceId);
    if (!policy) return [];
    const targets = await config.findTargets({ ...input, projectId: input.projectId }, policy);
    return targets.map((target) => ({ ...target, stepNumber }));
  };

  // A requested event reaches the approvers of the step that just started; any other event reaches every step's.
  const findApprovers = async ({
    eventType,
    targets
  }: {
    eventType: string;
    targets: TApprovalRequestTarget[];
  }): Promise<TAlertApprovers> => {
    const stepByRequestId = new Map(targets.map((target) => [target.requestId, target.stepNumber]));
    const requestIds = [...stepByRequestId.keys()];
    const requests = requestIds.length === 0 ? [] : await approvalReads.listRequestsByIds(requestIds, primary);
    const approvers = requests.flatMap((request) =>
      request.steps
        .filter((step) => eventType !== config.requestedEvent || step.stepNumber === stepByRequestId.get(request.id))
        .flatMap((step) => step.approvers)
    );
    const idsOf = (type: ApproverType) => [
      ...new Set(approvers.filter((approver) => approver.type === type).map((approver) => approver.id))
    ];
    return { userIds: idsOf(ApproverType.User), groupIds: idsOf(ApproverType.Group) };
  };

  const buildViewUrl = async (alert: TAlertContext): Promise<string> =>
    `${getConfig().SITE_URL}/organizations/${alert.orgId}/projects/secret-management/${alert.projectId}/approval?selectedTab=${config.approvalsTab}`;

  const buildPayload = (alert: TAlertContext, targets: TApprovalRequestTarget[], viewUrl: string): TAlertPayload => {
    const event = config.events[alert.eventType];

    return {
      alert: {
        id: alert.id,
        name: alert.name,
        orgId: alert.orgId,
        ...(alert.projectId ? { projectId: alert.projectId } : {}),
        resourceType: alert.resourceType,
        ...(alert.resourceId ? { resourceId: alert.resourceId } : {}),
        viewUrl
      },
      eventKey: alert.eventType,
      eventLabel: event.label,
      webhookType: `com.infisical.${alert.eventType}`,
      resourceKind: config.resourceKind,
      resourceOwnerKind: config.policyLabel,
      severity: event.severity,
      summary: event.describe(targets[0]),
      items: targets.map((target) => ({
        id: target.requestId,
        title: target.secretPath,
        summary: event.describe(target),
        url: `${viewUrl}&requestId=${encodeURIComponent(target.requestId)}`,
        fields: [
          {
            label: "Requester",
            // A machine identity has no email.
            value: target.requesterEmail ? `${target.requesterName} (${target.requesterEmail})` : target.requesterName
          },
          { label: "Policy", value: target.policyName },
          { label: "Environment", value: target.environment },
          { label: "Secret Path", value: target.secretPath },
          ...target.fields
        ]
      }))
    };
  };

  const assertResourceInScope = async ({
    orgId,
    projectId,
    resourceId
  }: {
    orgId: string;
    projectId?: string | null;
    resourceId?: string | null;
  }): Promise<void> => {
    if (!resourceId) return;
    const policy = await $findPolicy(resourceId);
    if (!policy || policy.organizationId !== orgId || policy.projectId !== projectId) {
      throw new NotFoundError({ message: `${config.policyLabel} with ID '${resourceId}' not found` });
    }
  };

  const assertPermission = async ({
    action,
    orgId,
    projectId,
    resourceId,
    actor
  }: TAlertPermissionInput): Promise<void> => {
    // No resourceId is a channel test from the Add policy wizard, before the policy exists. The alert service
    // still refuses to create one without a policy, since this provider doesn't support scope-wide alerts.
    if (!projectId) {
      throw new BadRequestError({ message: `${config.policyLabel} alerts require a project ID` });
    }

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    await assertResourceInScope({ orgId, projectId, resourceId });
    permission.assert({
      action: action === AlertPermissionAction.Read ? ProjectPermissionActions.Read : ProjectPermissionActions.Edit,
      subject: ProjectPermissionSub.SecretApproval
    });
  };

  return {
    resourceType: config.resourceType,
    events: Object.keys(config.events).map((key) => ({
      key,
      triggerType: AlertTriggerType.Event,
      conditionSchema: EventConditionSchema
    })),
    findEventTargets,
    findApprovers,
    buildViewUrl,
    buildPayload,
    targetId: (target) => target.requestId,
    assertPermission,
    assertResourceInScope,
    recipientPolicy: { allowProjectAdmins: true, allowEmailAddresses: true },
    getResourceNames: async ({ orgId, resourceIds }) =>
      new Map(
        (await findPoliciesByIds(approvalReads, resourceIds, config.policyType))
          .filter((policy) => policy.organizationId === orgId)
          .map((policy) => [policy.id, policy.name])
      )
  };
};

export const secretAccessPolicyAlertProviderFactory = (deps: TSecretApprovalPolicyAlertProviderDep) =>
  secretApprovalPolicyAlertProviderFactory(
    {
      policyType: ApprovalPolicyType.SecretAccess,
      resourceType: SECRET_ACCESS_POLICY_RESOURCE_TYPE,
      requestedEvent: SecretAccessRequestEvent.Requested,
      policyLabel: "Access policy",
      resourceKind: "Secret Access",
      approvalsTab: "resource-requests",
      events: {
        [SecretAccessRequestEvent.Requested]: {
          label: "Request",
          severity: "info",
          describe: (target) =>
            target.stepNumber > 1
              ? `${target.requesterName}'s request for access to ${where(target)} reached approval step ${target.stepNumber}`
              : `${target.requesterName} requested access to ${where(target)}`
        },
        [SecretAccessRequestEvent.Approved]: {
          label: "Approval",
          severity: "info",
          describe: (target) => `${target.requesterName}'s request for access to ${where(target)} was approved`
        },
        [SecretAccessRequestEvent.Denied]: {
          label: "Denial",
          severity: "warning",
          describe: (target) => `${target.requesterName}'s request for access to ${where(target)} was denied`
        },
        [SecretAccessRequestEvent.Bypassed]: {
          label: "Break-Glass",
          severity: "critical",
          describe: (target) => `${target.requesterName} used break-glass to get access to ${where(target)}`
        }
      },
      findTargets: async (input, policy) => {
        const requests = await findPolicyRequests(deps.approvalReads, {
          orgId: input.orgId,
          projectId: input.projectId,
          policyId: policy.id,
          requestIds: input.targetIds
        });
        const grants =
          requests.length === 0
            ? []
            : await deps.approvalReads.listGrantsByRequestIds(
                requests.map((request) => request.id),
                primary
              );
        const bypassReasonByRequestId = new Map(
          grants.flatMap((grant) =>
            grant.requestId && grant.bypassReason ? [[grant.requestId, grant.bypassReason]] : []
          )
        );

        return requests.flatMap((request) => {
          const bypassReason = bypassReasonByRequestId.get(request.id);
          const data = parseSecretAccessRequestData(request.requestData);
          const scope = data ? readRequestedScope(data.permissions) : null;
          if (!data || !scope) return [];

          return [
            {
              requestId: request.id,
              policyName: policy.name,
              requesterName: request.requesterName,
              requesterEmail: request.requesterEmail,
              environment: scope.envSlug,
              secretPath: scope.secretPath,
              fields: [
                {
                  label: "Duration",
                  value: data.isTemporary && data.temporaryRange ? formatDuration(data.temporaryRange) : "Permanent"
                },
                { label: "Permissions", value: readRequestedActions(data.permissions).join(", ") },
                ...(request.justification ? [{ label: "Justification", value: request.justification }] : []),
                ...(bypassReason ? [{ label: "Break-Glass Reason", value: bypassReason }] : [])
              ]
            }
          ];
        });
      }
    },
    deps
  );

export const secretChangePolicyAlertProviderFactory = (deps: TSecretApprovalPolicyAlertProviderDep) =>
  secretApprovalPolicyAlertProviderFactory(
    {
      policyType: ApprovalPolicyType.SecretChange,
      resourceType: SECRET_CHANGE_POLICY_RESOURCE_TYPE,
      requestedEvent: SecretChangeRequestEvent.Requested,
      policyLabel: "Change policy",
      resourceKind: "Secret Change",
      approvalsTab: "approval-requests",
      events: {
        [SecretChangeRequestEvent.Requested]: {
          label: "Request",
          severity: "info",
          describe: (target) => `${target.requesterName} requested changes to ${where(target)}`
        },
        [SecretChangeRequestEvent.Approved]: {
          label: "Approval",
          severity: "info",
          describe: (target) => `${target.requesterName}'s change request for ${where(target)} was approved`
        },
        [SecretChangeRequestEvent.Rejected]: {
          label: "Rejection",
          severity: "warning",
          describe: (target) => `${target.requesterName}'s change request for ${where(target)} was rejected`
        },
        [SecretChangeRequestEvent.Bypassed]: {
          label: "Merged Without Approval",
          severity: "critical",
          describe: (target) =>
            `${target.requesterName}'s change request for ${where(target)} was merged without approval`
        }
      },
      findTargets: async (input, policy) => {
        const approvalRequests = await findPolicyRequests(deps.approvalReads, {
          orgId: input.orgId,
          projectId: input.projectId,
          policyId: policy.id,
          requestIds: input.targetIds
        });
        const changeByRequestId = new Map(
          (
            await deps.secretApprovalPolicyAlertDAL.findChangeRequestsByApprovalRequestIds(
              approvalRequests.map((request) => request.id)
            )
          ).map((change) => [change.approvalRequestId, change])
        );
        const requests = approvalRequests.flatMap((request) => {
          const change = changeByRequestId.get(request.id);
          return change
            ? [
                {
                  ...change,
                  id: request.id,
                  requesterName: request.requesterName,
                  requesterEmail: request.requesterEmail
                }
              ]
            : [];
        });
        const folders = await deps.folderDAL.findSecretPathByFolderIds(
          input.projectId,
          requests.map((request) => request.folderId),
          undefined,
          { readFromPrimary: true }
        );
        const folderById = new Map(folders.flatMap((folder) => (folder ? [[folder.id, folder]] : [])));

        return requests.flatMap((request) => {
          const folder = folderById.get(request.folderId);
          if (!folder) return [];
          // An admin or a bypasser can merge someone else's request, so a bypass names who merged it.
          const mergedBy =
            [request.mergedByFirstName, request.mergedByLastName].filter(Boolean).join(" ").trim() ||
            request.mergedByUsername;

          return [
            {
              requestId: request.id,
              policyName: policy.name,
              requesterName: request.requesterName,
              requesterEmail: request.requesterEmail,
              environment: folder.environmentSlug,
              secretPath: folder.path,
              fields: [
                ...(request.commitMessage ? [{ label: "Message", value: request.commitMessage }] : []),
                ...(request.bypassReason && mergedBy
                  ? [
                      {
                        label: "Merged By",
                        value: request.mergedByEmail ? `${mergedBy} (${request.mergedByEmail})` : mergedBy
                      }
                    ]
                  : []),
                ...(request.bypassReason ? [{ label: "Bypass Reason", value: request.bypassReason }] : [])
              ]
            }
          ];
        });
      }
    },
    deps
  );
