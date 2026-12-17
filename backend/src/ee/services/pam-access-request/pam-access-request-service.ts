import { Knex } from "knex";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { PamResourcePermissionActions, TPamPermissionService } from "@app/domains/pam/pam/ce/module";
import {
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestStatus,
  ApproverType,
  PolicyManagementAction,
  TApprovalAccessService,
  TApprovalDecisionService,
  TApprovalGrantView,
  TApprovalLifecycleService,
  TApprovalPolicyService,
  TApprovalReads,
  TApprovalRequestService
} from "@app/domains/platform/approvals/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import {
  ChatPostFailure,
  SlackDirectMessageReadiness,
  TChatDeliveryService,
  TWorkflowIntegrationService,
  WorkflowIntegrationProvider
} from "@app/domains/platform/workflow-integrations/ce/module";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { toApprovalActorContext } from "@app/services/approval-policy/approval-policy-fns";
import {
  TAutoApprovalInputDetails,
  withAutoApprovalOutcome
} from "@app/services/approval-policy/approvals-legacy-shapes";
import { TAutoApprovalPolicyResponse } from "@app/services/approval-policy/auto-approval/auto-approval-types";
import { TPamAccessPolicyInputs } from "@app/services/approval-policy/pam-access/pam-access-policy-types";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TPamAccountDALFactory } from "../pam-account/pam-account-dal";
import { TPamFolderDALFactory } from "../pam-folder/pam-folder-dal";
import { PamAccessType } from "../pam/pam-enums";
import { resolveAccountByPath } from "../pam/pam-fns";
import { checkAccountAccess, verifyProductMembership } from "../pam/pam-permission";
import { TPamAccessApprovalType } from "./pam-access-approval-resource";
import { parseNotificationChannels, parseNotificationEvents } from "./pam-access-request-fns";
import {
  TAccessRequestActor,
  TBreakGlassAccessRequestDTO,
  TCheckGrantDTO,
  TCreateAccessRequestDTO,
  TGetAccessRequestCountDTO,
  TGetAccountApproversDTO,
  TGetApprovalConfigurationDTO,
  TGetSlackApproverMatchesDTO,
  TListAccessRequestsDTO,
  TListPendingMyApprovalDTO,
  TPamAccessRequestData,
  TSetApprovalConfigurationDTO
} from "./pam-access-request-types";
import { TPamFolderNotificationConfigDALFactory } from "./pam-folder-notification-config-dal";

type TPamAccessRequestServiceFactoryDep = {
  pamAccountDAL: Pick<TPamAccountDALFactory, "findByIdWithDetails" | "find" | "findOne">;
  pamFolderDAL: Pick<TPamFolderDALFactory, "findById" | "find" | "findOne" | "updateById">;
  projectPermissionService: TProjectPermissionService;
  pamPermissionService: TPamPermissionService;
  userDAL: Pick<TUserDALFactory, "findById" | "find">;
  machineIdentityService: Pick<TIdentityService, "findById">;
  pamFolderNotificationConfigDAL: Pick<
    TPamFolderNotificationConfigDALFactory,
    "findByFolderId" | "delete" | "insertMany" | "transaction"
  >;
  workflowIntegrationService: Pick<TWorkflowIntegrationService, "listInOrg" | "findInOrg">;
  approvalPolicyService: Pick<
    TApprovalPolicyService,
    "getScopeConfiguration" | "setScopeConfiguration" | "getRequestableScopes" | "getBypassableScopeIds"
  >;
  approvalRequestService: Pick<TApprovalRequestService, "createRequest" | "getRequestById">;
  approvalDecisionService: Pick<TApprovalDecisionService, "approveRequest">;
  approvalAccessService: Pick<
    TApprovalAccessService,
    | "getActiveGrant"
    | "getAccessStatuses"
    | "listScopeRequests"
    | "listPendingForApprover"
    | "countPendingForApprover"
    | "getApproverRoster"
  >;
  approvalLifecycleService: Pick<TApprovalLifecycleService, "within">;
  approvalReads: Pick<TApprovalReads, "findPolicy">;
  pamAccessApprovalResource: TPamAccessApprovalType;
  chatDeliveryService: Pick<TChatDeliveryService, "slackDirectMessageReadiness" | "findSlackUserByEmail">;
  userGroupMembershipDAL: Pick<TUserGroupMembershipDALFactory, "find">;
};

const MAX_SLACK_MATCH_LOOKUPS = 50;

export type TPamAccessRequestServiceFactory = ReturnType<typeof pamAccessRequestServiceFactory>;

const toNotificationConfigKey = (config: {
  workflowIntegrationId: string;
  channels: { id: string }[];
  events: string[];
}) =>
  JSON.stringify([
    config.workflowIntegrationId,
    config.channels.map((channel) => channel.id).sort(),
    [...config.events].sort()
  ]);

export const pamAccessRequestServiceFactory = ({
  pamAccountDAL,
  pamFolderDAL,
  projectPermissionService,
  pamPermissionService,
  userDAL,
  machineIdentityService,
  pamFolderNotificationConfigDAL,
  workflowIntegrationService,
  approvalPolicyService,
  approvalRequestService,
  approvalDecisionService,
  approvalAccessService,
  approvalLifecycleService,
  approvalReads,
  pamAccessApprovalResource,
  chatDeliveryService,
  userGroupMembershipDAL
}: TPamAccessRequestServiceFactoryDep) => {
  const toSubjectActor = ({ actorId, actor }: TAccessRequestActor) => ({ id: actorId, type: actor });

  // Requests and grants attribute their actor to exactly one column: a user or a machine identity.
  // These build the matching filter so every lookup stays scoped to the calling actor's own rows.
  // Machine identities have no email; their name is the only human-readable attribution available.
  const resolveRequesterDisplay = async ({ actorId, actor }: TAccessRequestActor) => {
    if (actor === ActorType.IDENTITY) {
      const identity = await machineIdentityService.findById(actorId);
      return { name: identity?.name || actorId, email: "" };
    }
    const user = await userDAL.findById(actorId);
    if (!user) return { name: actorId, email: "" };
    const fullName = [user.firstName, user.lastName].filter((part): part is string => Boolean(part?.trim())).join(" ");
    return { name: fullName || user.username || user.email || actorId, email: user.email ?? "" };
  };

  const getNotificationConfigs = async (folderId: string, orgId: string) => {
    const configs = await pamFolderNotificationConfigDAL.findByFolderId(folderId);
    const integrations = await workflowIntegrationService.listInOrg({
      orgId,
      ids: [...new Set(configs.map((config) => config.workflowIntegrationId))]
    });
    const integrationById = new Map(integrations.map((integration) => [integration.id, integration]));
    return configs.flatMap((config) => {
      const integration = integrationById.get(config.workflowIntegrationId);
      if (!integration) return [];
      return [
        {
          id: config.id,
          workflowIntegrationId: config.workflowIntegrationId,
          integration: integration.provider,
          integrationSlug: integration.slug,
          channels: parseNotificationChannels(config.channels),
          events: parseNotificationEvents(config.events)
        }
      ];
    });
  };

  const $getScopeConfiguration = async (folderId: string, actor: TActorContext) => {
    const config = await approvalPolicyService.getScopeConfiguration(
      ApprovalPolicyType.PamAccess,
      ApprovalPolicyScope.PamFolder,
      folderId,
      toApprovalActorContext(actor)
    );
    return { ...config, autoApproval: config.autoApproval as TAutoApprovalPolicyResponse };
  };

  // Guards cross-project IDOR and checks the actor may manage the configuration
  const assertFolderPolicyManagement = async (folderId: string, projectId: string, ctx: TActorContext) => {
    await pamAccessApprovalResource.assertCanManagePolicy?.({
      projectId,
      scopeId: folderId,
      actor: toApprovalActorContext(ctx),
      action: PolicyManagementAction.Edit
    });

    const folder = await pamFolderDAL.findById(folderId);
    if (!folder || folder.projectId !== projectId) {
      throw new NotFoundError({ message: "Folder not found" });
    }
    return folder;
  };

  // Attach the access grant's expiry and status to each request. Requests themselves carry no expiry
  // or revocation state; the meaningful "expires"/"revoked" lives on the grant created on approval.
  const getApprovalConfiguration = async ({ folderId, projectId, actor }: TGetApprovalConfigurationDTO) => {
    await verifyProductMembership(projectPermissionService, projectId, actor);

    const folder = await pamFolderDAL.findById(folderId);
    if (!folder || folder.projectId !== projectId) {
      throw new NotFoundError({ message: "Folder not found" });
    }

    const { steps, bypassers, autoApproval } = await $getScopeConfiguration(folderId, actor);

    return {
      steps: steps.map((step) => ({ approvers: step.approvers })),
      notificationConfigs: await getNotificationConfigs(folderId, actor.org.id),
      breakGlassUsers: bypassers,
      autoApproval,
      emailApproversOnRequest: folder.emailApproversOnRequest,
      slackApprovers: {
        workflowIntegrationId: folder.slackApproversWorkflowIntegrationId ?? null,
        integrationSlug: folder.slackApproversWorkflowIntegrationId
          ? ((
              await workflowIntegrationService.findInOrg({
                orgId: actor.org.id,
                id: folder.slackApproversWorkflowIntegrationId,
                provider: WorkflowIntegrationProvider.Slack
              })
            )?.slug ?? null)
          : null,
        allowDecisions: folder.slackApproversAllowDecisions
      }
    };
  };

  const $findSlackIntegrationInOrg = async (workflowIntegrationId: string, orgId: string) => {
    const slackIntegration = await workflowIntegrationService.findInOrg({
      orgId,
      id: workflowIntegrationId,
      provider: WorkflowIntegrationProvider.Slack
    });
    if (!slackIntegration?.isInstalled()) {
      throw new BadRequestError({ message: "Slack integration not found in your organization" });
    }
    return slackIntegration;
  };

  const getSlackApproverMatches = async ({
    folderId,
    projectId,
    workflowIntegrationId,
    approvers,
    actor
  }: TGetSlackApproverMatchesDTO) => {
    await verifyProductMembership(projectPermissionService, projectId, actor);
    await assertFolderPolicyManagement(folderId, projectId, actor);
    // Only folder members can be approvers, which also keeps lookups inside this organization.
    await pamAccessApprovalResource.verifyPolicyActors?.({ projectId, scopeId: folderId, approvers, bypassers: [] });

    await $findSlackIntegrationInOrg(workflowIntegrationId, actor.org.id);
    const noMatches = (readiness: SlackDirectMessageReadiness) => ({
      readiness,
      approvers: approvers.map((approver) => ({
        ...approver,
        matched: 0,
        total: 0,
        checked: false
      }))
    });
    const readiness = await chatDeliveryService.slackDirectMessageReadiness({
      orgId: actor.org.id,
      integrationId: workflowIntegrationId
    });
    if (readiness !== SlackDirectMessageReadiness.Ready) {
      return noMatches(readiness ?? SlackDirectMessageReadiness.NeedsReconnect);
    }

    const userIdsByApprover = await Promise.all(
      approvers.map(async (approver) =>
        approver.type === ApproverType.User
          ? [approver.id]
          : (await userGroupMembershipDAL.find({ groupId: approver.id })).map((membership) => membership.userId)
      )
    );
    const allUserIds = [...new Set(userIdsByApprover.flat())];
    const users = allUserIds.length ? await userDAL.find({ $in: { id: allUserIds } }) : [];
    const emailByUserId = new Map(users.map((user) => [user.id, user.email]));

    // users.lookupByEmail is rate limited per workspace, so a large group is only partly checked.
    const slackUserIdByUserId = new Map<string, string | null>();
    for (const userId of allUserIds.slice(0, MAX_SLACK_MATCH_LOOKUPS)) {
      const email = emailByUserId.get(userId);
      if (!email) {
        slackUserIdByUserId.set(userId, null);
        continue;
      }
      // eslint-disable-next-line no-await-in-loop -- one lookup at a time keeps us under Slack's per-workspace rate limit
      const found = await chatDeliveryService.findSlackUserByEmail({
        orgId: actor.org.id,
        integrationId: workflowIntegrationId,
        email
      });
      if (found.status === "integration-missing") return noMatches(SlackDirectMessageReadiness.NeedsReconnect);
      if (found.status === "refused") {
        if (found.refusal.failure === ChatPostFailure.AuthRejected) {
          return noMatches(SlackDirectMessageReadiness.NeedsReconnect);
        }
        break;
      }
      slackUserIdByUserId.set(userId, found.status === "found" ? found.slackUserId : null);
    }

    return {
      readiness: SlackDirectMessageReadiness.Ready,
      approvers: approvers.map((approver, index) => {
        const userIds = userIdsByApprover[index];
        const checkedIds = userIds.filter((userId) => slackUserIdByUserId.has(userId));
        return {
          ...approver,
          matched: checkedIds.filter((userId) => slackUserIdByUserId.get(userId)).length,
          total: userIds.length,
          checked: checkedIds.length === userIds.length
        };
      })
    };
  };

  const setApprovalConfiguration = async ({
    folderId,
    projectId,
    steps,
    notificationConfigs,
    breakGlassUsers,
    autoApproval,
    emailApproversOnRequest,
    slackApprovers,
    actor
  }: TSetApprovalConfigurationDTO) => {
    await verifyProductMembership(projectPermissionService, projectId, actor);
    const folder = await assertFolderPolicyManagement(folderId, projectId, actor);

    if (steps.length > 1) {
      throw new BadRequestError({ message: "Phase 1 only supports a single approval step" });
    }

    const requestedApprovers = steps.flatMap((step) => step.approvers);
    const managesBreakGlass = breakGlassUsers !== undefined;
    const dedupedBreakGlassUsers = [
      ...new Map((breakGlassUsers ?? []).map((bypasser) => [`${bypasser.type}:${bypasser.id}`, bypasser])).values()
    ];

    if (dedupedBreakGlassUsers.length > 0 && requestedApprovers.length === 0) {
      // An omitted config leaves the stored rules in place, so they still count
      const rules = autoApproval
        ? autoApproval.rules
        : (await $getScopeConfiguration(folderId, actor)).autoApproval.rules;
      if (!rules.length) {
        throw new BadRequestError({
          message: "Break-glass users can only be configured on a folder that has approvers or auto-approval rules"
        });
      }
    }

    const slackApproversIntegration = slackApprovers?.workflowIntegrationId
      ? await $findSlackIntegrationInOrg(slackApprovers.workflowIntegrationId, actor.org.id)
      : null;

    await pamAccessApprovalResource.verifyPolicyActors?.({
      projectId,
      scopeId: folderId,
      approvers: requestedApprovers,
      bypassers: dedupedBreakGlassUsers
    });

    let removedNotificationConfigIds: string[] = [];
    if (notificationConfigs !== undefined) {
      if (notificationConfigs.length > 0) {
        const integrationIds = [...new Set(notificationConfigs.map((c) => c.workflowIntegrationId))];
        const integrations = await workflowIntegrationService.listInOrg({ orgId: actor.org.id, ids: integrationIds });
        const integrationById = new Map(integrations.map((i) => [i.id, i]));

        for (const config of notificationConfigs) {
          const integration = integrationById.get(config.workflowIntegrationId);
          if (!integration) {
            throw new BadRequestError({ message: "Workflow integration not found in your organization" });
          }
          if (!integration.isProvider(WorkflowIntegrationProvider.Slack)) {
            throw new BadRequestError({
              message: "Only Slack workflow integrations are supported for PAM notifications"
            });
          }
        }
      }

      // Legacy Slack configs can only be removed, so every config sent back must match a stored one.
      const unmatchedKeyById = new Map<string, string>(
        (await pamFolderNotificationConfigDAL.findByFolderId(folderId)).map((row) => [
          row.id,
          toNotificationConfigKey({
            workflowIntegrationId: row.workflowIntegrationId,
            channels: parseNotificationChannels(row.channels),
            events: parseNotificationEvents(row.events)
          })
        ])
      );
      for (const config of notificationConfigs) {
        const key = toNotificationConfigKey(config);
        const matchedId = [...unmatchedKeyById.keys()].find((id) => unmatchedKeyById.get(id) === key);
        if (!matchedId) {
          throw new BadRequestError({
            message:
              "Slack notifications on PAM folders can no longer be added or edited, only removed. Create an alert on the folder instead."
          });
        }
        unmatchedKeyById.delete(matchedId);
      }
      removedNotificationConfigIds = [...unmatchedKeyById.keys()];
    }

    const { policyId } = await approvalPolicyService.setScopeConfiguration(
      ApprovalPolicyType.PamAccess,
      ApprovalPolicyScope.PamFolder,
      folderId,
      {
        steps: steps.map((step) => ({ requiredApprovals: 1, approvers: step.approvers })),
        ...(managesBreakGlass ? { bypassers: dedupedBreakGlassUsers } : {}),
        ...(autoApproval ? { autoApproval } : {}),
        name: `PAM Folder Approval - ${folder.name}`,
        conditions: [],
        constraints: { accessDuration: { min: "30s", max: "7d" } }
      },
      toApprovalActorContext(actor)
    );

    // Removed only once the policy saves, so a failed save keeps the Slack configs.
    if (removedNotificationConfigIds.length > 0) {
      await pamFolderNotificationConfigDAL.delete({ $in: { id: removedNotificationConfigIds } });
    }

    if (emailApproversOnRequest !== undefined || slackApprovers !== undefined) {
      await pamFolderDAL.updateById(folderId, {
        ...(emailApproversOnRequest !== undefined ? { emailApproversOnRequest } : {}),
        ...(slackApprovers !== undefined
          ? {
              slackApproversWorkflowIntegrationId: slackApprovers.workflowIntegrationId,
              slackApproversAllowDecisions: Boolean(
                slackApprovers.workflowIntegrationId && slackApprovers.allowDecisions
              )
            }
          : {})
      });
    }

    return {
      policyId,
      folderId,
      stepCount: steps.length,
      notificationConfigCount: notificationConfigs?.length,
      breakGlassUserCount: managesBreakGlass ? dedupedBreakGlassUsers.length : undefined,
      autoApprovalRuleCount: autoApproval?.rules.length,
      emailApproversOnRequest,
      slackApprovers,
      slackApproversIntegrationSlug: slackApproversIntegration?.slug ?? null
    };
  };

  const breakGlassRequest = async ({ requestId, projectId, bypassReason, actor }: TBreakGlassAccessRequestDTO) => {
    await verifyProductMembership(projectPermissionService, projectId, actor);

    const trimmedReason = bypassReason.trim();
    if (trimmedReason.length < 10) {
      throw new BadRequestError({
        message: "A break-glass reason of at least 10 characters is required. It is recorded in the audit log."
      });
    }

    if (actor.principal.type !== ActorType.USER) {
      throw new ForbiddenRequestError({ message: "Only users can break glass on an access request" });
    }

    const request = await approvalRequestService
      .getRequestById(requestId, toApprovalActorContext(actor))
      .then(({ request: found }) => found)
      .catch((error: unknown) => {
        if (error instanceof PermissionDeniedError) return null;
        throw error;
      });
    if (!request || request.projectId !== projectId || request.type !== ApprovalPolicyType.PamAccess) {
      throw new NotFoundError({ message: "Request not found" });
    }

    if (request.requesterId !== actor.principal.id) {
      throw new ForbiddenRequestError({ message: "You can only break glass on your own access request" });
    }

    const requestData = request.requestData as { version: number; requestData: TPamAccessRequestData } | null;
    const folderId = requestData?.requestData?.folderId;
    const accountId = requestData?.requestData?.accountId;
    if (!folderId || !accountId) {
      throw new BadRequestError({ message: "This request is missing the account it was raised for" });
    }

    const account = await pamAccountDAL.findByIdWithDetails(accountId);
    if (!account || account.projectId !== projectId || account.folderId !== folderId) {
      throw new BadRequestError({
        message: "This request is no longer valid because the account has moved or been removed"
      });
    }

    const accessType = requestData.requestData.accessType ?? PamAccessType.Session;

    await pamAccessApprovalResource.assertBreakGlassEligible({
      projectId,
      accountId,
      folderId,
      accessType,
      actor: toApprovalActorContext(actor)
    });

    const policy = request.policyId ? await approvalReads.findPolicy(request.policyId) : null;

    const { request: updatedRequest, bypassMetadata } = await approvalDecisionService.approveRequest(
      requestId,
      { bypassReason: trimmedReason },
      toApprovalActorContext(actor),
      ApprovalPolicyType.PamAccess
    );

    if (!bypassMetadata) {
      throw new BadRequestError({
        message: "Break-glass could not be applied because this folder's approval configuration changed. Try again."
      });
    }

    return {
      request: updatedRequest,
      accountId,
      folderId,
      accountType: account.accountType,
      grantId: bypassMetadata.grantId,
      policyId: policy?.id ?? null,
      policyName: policy?.name,
      accountName: account.name,
      folderName: account.folderName,
      granteeName: request.requesterName,
      granteeEmail: request.requesterEmail,
      accessDuration: requestData.requestData.duration,
      approverCount: bypassMetadata.approverCount
    };
  };

  const createRequest = async ({
    accountId,
    path,
    projectId,
    reason,
    duration,
    accessType = PamAccessType.Session,
    breakGlass = false,
    autoApprovalInputs,
    deviceVerificationId,
    actor
  }: TCreateAccessRequestDTO) => {
    const trimmedReason = reason?.trim() || undefined;

    if (!accountId && !path) {
      throw new BadRequestError({ message: "Either 'accountId' or 'path' is required" });
    }

    if (breakGlass && (trimmedReason?.length ?? 0) < 10) {
      throw new BadRequestError({
        message: "A reason of at least 10 characters is required to break glass. It is recorded in the audit log."
      });
    }

    // The CLI supplies a 'folderName/accountName' path; the dashboard supplies an accountId.
    const account = path
      ? await resolveAccountByPath({ pamFolderDAL, pamAccountDAL }, projectId, path)
      : await pamAccountDAL.findByIdWithDetails(accountId as string);
    if (!account || account.projectId !== projectId) {
      throw new NotFoundError({ message: "Account not found" });
    }

    if (!account.folderId) {
      throw new BadRequestError({ message: "Account must be in a folder to require approval" });
    }

    if (breakGlass) {
      await pamAccessApprovalResource.assertBreakGlassEligible({
        projectId,
        accountId: account.id,
        folderId: account.folderId,
        accessType,
        actor: toApprovalActorContext(actor)
      });
    }

    const requester = await resolveRequesterDisplay({ actorId: actor.principal.id, actor: actor.principal.type });

    const { request, grantId } = await approvalRequestService.createRequest(
      ApprovalPolicyType.PamAccess,
      {
        scope: ApprovalPolicyScope.PamFolder,
        scopeId: account.folderId,
        requestData: {
          accountId: account.id,
          folderId: account.folderId,
          reason: trimmedReason,
          duration,
          accessType,
          deviceVerificationId
        },
        justification: trimmedReason,
        skipApproverNotification: breakGlass,
        autoApprovalInputs,
        skipAutoApproval: breakGlass,
        machineIdentityId: actor.principal.type === ActorType.IDENTITY ? actor.principal.id : undefined,
        requesterName: requester.name,
        requesterEmail: requester.email
      },
      toApprovalActorContext(actor)
    );

    if (breakGlass) {
      const result = await breakGlassRequest({
        requestId: request.id,
        projectId,
        bypassReason: trimmedReason as string,
        actor
      });
      return {
        request: withAutoApprovalOutcome(result.request),
        accountId: account.id,
        accountName: account.name,
        folderId: account.folderId,
        folderName: account.folderName,
        accountType: account.accountType,
        accessType,
        brokeGlass: true as const,
        breakGlassMetadata: result,
        grantId: undefined
      };
    }

    return {
      request: withAutoApprovalOutcome(request),
      accountId: account.id,
      accountName: account.name,
      folderId: account.folderId,
      folderName: account.folderName,
      accountType: account.accountType,
      accessType,
      brokeGlass: false as const,
      breakGlassMetadata: undefined,
      grantId
    };
  };

  const listRequests = async ({ projectId, folderId, status, offset, limit, actor }: TListAccessRequestsDTO) => {
    await verifyProductMembership(projectPermissionService, projectId, actor);

    if (!folderId) {
      throw new BadRequestError({ message: "folderId is required" });
    }

    const { requests, totalCount } = await approvalAccessService.listScopeRequests(
      ApprovalPolicyType.PamAccess,
      ApprovalPolicyScope.PamFolder,
      folderId,
      { status: status as ApprovalRequestStatus | undefined, offset, limit },
      toApprovalActorContext(actor)
    );

    return {
      requests: (await pamAccessApprovalResource.decorateRequests(requests)).map(withAutoApprovalOutcome),
      totalCount
    };
  };

  const listPendingMyApproval = async ({ projectId, folderId, actor: ctx }: TListPendingMyApprovalDTO) => {
    await verifyProductMembership(projectPermissionService, projectId, ctx);

    const { requests } = await approvalAccessService.listPendingForApprover(
      ApprovalPolicyType.PamAccess,
      ApprovalPolicyScope.PamFolder,
      { projectId, scopeId: folderId },
      toApprovalActorContext(ctx)
    );

    return { requests: (await pamAccessApprovalResource.decorateRequests(requests)).map(withAutoApprovalOutcome) };
  };

  const getCount = async ({ projectId, actor: ctx }: TGetAccessRequestCountDTO) => {
    await verifyProductMembership(projectPermissionService, projectId, ctx);

    return approvalAccessService.countPendingForApprover(
      ApprovalPolicyType.PamAccess,
      ApprovalPolicyScope.PamFolder,
      projectId,
      toApprovalActorContext(ctx)
    );
  };

  const cleanupFolderResources = (folderId: string, tx: Knex) =>
    approvalLifecycleService
      .within(sealKnexTransaction(tx))
      .reapScope(ApprovalPolicyType.PamAccess, ApprovalPolicyScope.PamFolder, folderId);

  const cleanupAccountResources = (
    {
      accountId,
      projectId,
      actorId
    }: { accountId: string; folderId?: string | null; projectId: string; actorId: string },
    tx: Knex
  ) =>
    approvalLifecycleService.within(sealKnexTransaction(tx)).reapSubject(ApprovalPolicyType.PamAccess, {
      projectId,
      inputs: { accountId } as TPamAccessPolicyInputs,
      actorId,
      reason: "Account deleted"
    });

  const checkGrant = async ({
    accountId,
    accountFolderId,
    projectId,
    accessType = PamAccessType.Session,
    ...actorCtx
  }: TCheckGrantDTO): Promise<TApprovalGrantView | null> =>
    approvalAccessService.getActiveGrant(ApprovalPolicyType.PamAccess, projectId, toSubjectActor(actorCtx), {
      accountId,
      folderId: accountFolderId as string,
      accessType
    });

  const getAccessStatusBatch = async (
    actorCtx: TAccessRequestActor,
    accountIds: string[],
    projectId: string,
    accessType: PamAccessType = PamAccessType.Session
  ) => {
    const statuses = await approvalAccessService.getAccessStatuses(
      ApprovalPolicyType.PamAccess,
      projectId,
      toSubjectActor(actorCtx),
      accountIds.map((accountId) => ({ accountId, accessType }))
    );

    return new Map(accountIds.map((accountId, i) => [accountId, statuses[i]]));
  };

  // A folder is configured for an account when its policy has an approver, or auto-approval rules the account's
  // template lets decide its requests. Anything else surfaces the unavailable flag.
  const getFolderPolicyConfigured = async (folderIds: string[]) => {
    const hasApproversByFolderId = new Map(
      (
        await approvalPolicyService.getRequestableScopes(
          ApprovalPolicyType.PamAccess,
          ApprovalPolicyScope.PamFolder,
          folderIds
        )
      ).map(({ scopeId, hasApprovers }) => [scopeId, hasApprovers])
    );
    return {
      isConfiguredFor: (folderId: string, allowAutoApproval: boolean) => {
        const hasApprovers = hasApproversByFolderId.get(folderId);
        return hasApprovers !== undefined && (hasApprovers || allowAutoApproval);
      }
    };
  };

  // Of the given folders, the ones where this actor is a named break-glass user. Drives whether the
  // account list offers the break-glass action at all.
  const getBreakGlassUserFolders = async (
    folderIds: string[],
    actorCtx: TAccessRequestActor,
    orgId: string
  ): Promise<Set<string>> =>
    new Set(
      await approvalPolicyService.getBypassableScopeIds(
        ApprovalPolicyType.PamAccess,
        ApprovalPolicyScope.PamFolder,
        folderIds,
        { id: actorCtx.actorId, type: actorCtx.actor, orgId }
      )
    );

  const getAccountApprovers = async ({
    accountId,
    projectId,
    accessType = PamAccessType.Session,
    actor: ctx
  }: TGetAccountApproversDTO) => {
    await verifyProductMembership(projectPermissionService, projectId, ctx);

    const account = await pamAccountDAL.findByIdWithDetails(accountId);
    if (!account || account.projectId !== projectId) {
      throw new NotFoundError({ message: "Account not found" });
    }

    await checkAccountAccess(
      pamPermissionService,
      account.id,
      account.folderId,
      projectId,
      accessType === PamAccessType.Credential
        ? PamResourcePermissionActions.ViewCredentials
        : PamResourcePermissionActions.LaunchSessions,
      ctx
    );

    if (!account.folderId) {
      return { steps: [], autoApprovalInputs: [], autoApprovalOnly: false };
    }

    const roster = await approvalAccessService.getApproverRoster(
      ApprovalPolicyType.PamAccess,
      ApprovalPolicyScope.PamFolder,
      {
        projectId,
        scopeId: account.folderId,
        inputs: { accountId: account.id, accessType } as TPamAccessPolicyInputs
      },
      { id: ctx.principal.id, type: ctx.principal.type }
    );
    return { ...roster, autoApprovalInputs: roster.autoApprovalInputs as TAutoApprovalInputDetails };
  };

  return {
    getApprovalConfiguration,
    getSlackApproverMatches,
    getAccountApprovers,
    setApprovalConfiguration,
    createRequest,
    breakGlassRequest,
    listRequests,
    listPendingMyApproval,
    getCount,
    checkGrant,
    getAccessStatusBatch,
    getFolderPolicyConfigured,
    getBreakGlassUserFolders,
    cleanupFolderResources,
    cleanupAccountResources
  };
};
