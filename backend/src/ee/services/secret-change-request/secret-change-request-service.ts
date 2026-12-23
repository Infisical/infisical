import { Knex } from "knex";

import { AccessScope, ProjectMembershipRole, TApprovalRequests, TSecretChangeRequests } from "@app/db/schemas";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionSecretApprovalRequestActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { groupBy, groupByUnique, unique } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { alphaNumericNanoId } from "@app/lib/nanoid";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { EnforcementLevel, TActorInput } from "@app/lib/types";
import {
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestStatus
} from "@app/services/approval-policy/approval-policy-enums";
import { TApprovalRequestDALFactory } from "@app/services/approval-policy/approval-request-dal";
import {
  claimUnusedAutoApprovalRecords,
  createApprovalRequestWithSteps,
  isEligibleStepApprover,
  resolveStepApproverUserIds,
  upsertApprovalRequestStepDecision
} from "@app/services/approval-policy/approval-request-fns";
import { toAutoApprovalOutcome } from "@app/services/approval-policy/auto-approval/auto-approval-fns";
import {
  TAutoApprovalInputValue,
  TAutoApprovalOutcome,
  TStoredAutoApproval
} from "@app/services/approval-policy/auto-approval/auto-approval-types";
import { assertSecretValuesWithinSizeLimit } from "@app/services/secret-v2-bridge/secret-size-limit-fns";
import { SecretOperations } from "@app/services/secret-v2-bridge/secret-v2-bridge-types";
import { prepareSecretWriteCiphers } from "@app/services/secret-v2-bridge/secret-write-cipher-fns";
import { TSecretQueueFactory } from "@app/services/secret/secret-queue";
import { ChangeRequestWebhookAction } from "@app/services/webhook/webhook-types";

import { BypasserType } from "../access-approval-policy/access-approval-policy-types";
import { TSecretChangePolicy } from "../secret-change-policy/secret-change-policy-types";
import { pickApprovalCommitColumns, secretApprovalRequestCommitFnsFactory } from "./secret-change-request-commit-fns";
import {
  buildSecretApprovalCommitValueAccess,
  formatSecretApprovalCommitsV2Bridge
} from "./secret-change-request-details-fns";
import { buildSecretChangeRequestEvent, SecretChangeRequestEvent } from "./secret-change-request-events";
import {
  buildAutoApprovalAuditMetadata,
  groupUserIdsByGroupId,
  isGroupActor,
  resolveActorUserIds,
  secretChangeRequestFnsFactory,
  toApprovalRequestUser,
  toDeletedSecretChangePolicyStub,
  toSecretChangeRequest,
  toSecretChangeRequestBase,
  toSecretChangeRequestCommit,
  toSecretChangeRequestListItem,
  toSecretChangeRequestReview
} from "./secret-change-request-fns";
import {
  buildRequestedByActor,
  buildSecretMutationEvents,
  secretApprovalRequestMergeFnsFactory,
  TMergedSecretsV2Bridge
} from "./secret-change-request-merge-fns";
import { secretChangeRequestSecretImportsFnsFactory } from "./secret-change-request-secret-imports-fns";
import {
  ApprovalStatus,
  RequestState,
  TApprovalRequestCountDTO,
  TApprovalRequestUser,
  TListApprovalsDTO,
  TSecretChangeRequestAutoApprovalResult,
  TSecretChangeRequestMethods,
  TSecretChangeRequestPolicySummary,
  TSecretChangeRequestServiceFactoryDep,
  TWriteSecretChangeRequestInput
} from "./secret-change-request-types";

type TRequestSteps = Awaited<ReturnType<TApprovalRequestDALFactory["findStepsByRequestId"]>>;
type TReviewState = { hasRejectedReview: boolean; isApprovedByReviewers: boolean };

const POLICY_DELETED_MESSAGE = "The policy associated with this secret approval request has been deleted.";

export type TSecretChangeRequestServiceFactory = ReturnType<typeof secretChangeRequestServiceFactory>;

export const secretChangeRequestServiceFactory = ({
  approvalRequestDAL,
  approvalRequestStepsDAL,
  approvalRequestStepEligibleApproversDAL,
  approvalRequestApprovalsDAL,
  approvalPolicyDAL,
  secretChangeRequestDAL,
  membershipUserDAL,
  secretChangePolicyService,
  autoApprovalService,
  secretsPermissionService,
  licenseService,
  userGroupMembershipDAL,
  folderDAL,
  projectDAL,
  projectEnvDAL,
  kmsDataKeyService,
  secretV2BridgeDAL,
  secretVersionV2BridgeDAL,
  secretVersionTagV2BridgeDAL,
  secretTagDAL,
  resourceMetadataDAL,
  folderCommitService,
  eventEmitter,
  secretQueueService,
  secretValidationRuleService,
  userDAL,
  machineIdentityService,
  secretsChatNotificationService,
  inAppNotificationService,
  queueService,
  telemetryService,
  secretImportDAL,
  secretImportVersionDAL,
  auditLogService
}: TSecretChangeRequestServiceFactoryDep) => {
  const { buildSecretApprovalCommits, validateSecrets } = secretApprovalRequestCommitFnsFactory({
    secretsPermissionService,
    folderDAL,
    projectDAL,
    kmsDataKeyService,
    secretV2BridgeDAL,
    secretVersionV2BridgeDAL,
    secretTagDAL,
    secretValidationRuleService
  });

  const {
    detectSecretApprovalCommitConflicts,
    applySecretApprovalCommitsV2Bridge,
    findMergedFolder,
    syncMergedSecrets,
    notifySecretApprovalBypass
  } = secretApprovalRequestMergeFnsFactory({
    folderDAL,
    secretV2BridgeDAL,
    secretVersionV2BridgeDAL,
    secretVersionTagV2BridgeDAL,
    secretTagDAL,
    resourceMetadataDAL,
    folderCommitService,
    eventEmitter,
    secretQueueService,
    secretChangeRequestDAL,
    validateSecrets,
    userDAL,
    inAppNotificationService
  });

  const { resolveRequester, queueChangeRequestWebhook, runSecretChangeRequestSideEffects } =
    secretChangeRequestFnsFactory({
      userDAL,
      machineIdentityService,
      projectDAL,
      projectEnvDAL,
      secretsChatNotificationService,
      inAppNotificationService,
      queueService,
      telemetryService
    });

  const findFolderIdsWithOpenRequests = (folderIds: string[], tx?: Knex) =>
    secretChangeRequestDAL.findFolderIdsWithOpenRequests(folderIds, tx);

  const $findSecretChangeRequestOrThrow = async (requestId: string, tx?: Knex) => {
    const approvalRequest = await approvalRequestDAL.findById(requestId, tx);
    if (!approvalRequest || approvalRequest.type !== ApprovalPolicyType.SecretChange) {
      throw new NotFoundError({ message: `Secret approval request with ID '${requestId}' not found` });
    }
    const secretChangeRequest = await secretChangeRequestDAL.findOne({ approvalRequestId: approvalRequest.id }, tx);
    if (!secretChangeRequest) {
      throw new NotFoundError({ message: `Secret approval request with ID '${requestId}' not found` });
    }
    return { approvalRequest, secretChangeRequest };
  };

  const $findSecretChangePolicyOrThrow = async (policyId: string | null | undefined, tx?: Knex) => {
    const findPolicy = (id: string) => secretChangePolicyService.findSecretChangePolicyById(id, tx);
    let policy;
    if (policyId) {
      policy = tx
        ? await findPolicy(policyId)
        : await requestMemoize(requestMemoKeys.secretChangePolicyFindById(policyId), () => findPolicy(policyId));
    }
    if (!policy) {
      throw new BadRequestError({ message: POLICY_DELETED_MESSAGE });
    }
    return policy;
  };

  const $assertCanActOnRequest = async ({
    approvalRequest,
    actor,
    action
  }: {
    approvalRequest: TApprovalRequests;
    action: "review" | "merge" | "update";
  } & TActorInput) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({
      actor,
      projectId: approvalRequest.projectId
    });

    const steps = await approvalRequestDAL.findStepsByRequestId(approvalRequest.id);
    const currentStep = steps.find((step) => step.stepNumber === approvalRequest.currentStep);
    if (!currentStep) {
      throw new BadRequestError({
        message: `Secret approval request with ID '${approvalRequest.id}' has no approval step to ${action}.`
      });
    }

    const userGroups = await requestMemoize(
      requestMemoKeys.userGroupMembershipsInOrg(actor.principal.id, actor.org.id),
      () => userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg(actor.principal.id, actor.org.id)
    );
    const userGroupIds = new Set(userGroups.map((group) => group.groupId));
    if (
      !permission.hasRole({ slug: ProjectMembershipRole.Admin }) &&
      approvalRequest.requesterId !== actor.principal.id &&
      !isEligibleStepApprover(currentStep, actor.principal.id, userGroupIds)
    ) {
      throw new ForbiddenRequestError({ message: "User has insufficient privileges" });
    }

    return { permission, steps, currentStep, userGroupIds };
  };

  const $findUnmetStep = (steps: TRequestSteps, eligibleByStepId: Map<string, Set<string>>) =>
    steps
      .map((step) => {
        const eligibleUserIds = eligibleByStepId.get(step.id) ?? new Set<string>();
        const approvedCount = new Set(
          step.approvals
            .filter(
              (approval) =>
                approval.decision === ApprovalRequestApprovalDecision.Approved &&
                eligibleUserIds.has(approval.approverUserId)
            )
            .map((approval) => approval.approverUserId)
        ).size;
        return { step, approvedCount };
      })
      .find(({ step, approvedCount }) => approvedCount < step.requiredApprovals);

  const $resolveMergeBypass = ({
    unmetStep,
    slug,
    isSoftEnforcement,
    canBypass,
    bypassReason
  }: {
    unmetStep: ReturnType<typeof $findUnmetStep>;
    slug: string;
    isSoftEnforcement: boolean;
    canBypass: boolean;
    bypassReason?: string;
  }): { isMergedViaBypass: true; bypassReason: string } | { isMergedViaBypass: false; bypassReason: null } => {
    if (!unmetStep) return { isMergedViaBypass: false, bypassReason: null };
    if (!(isSoftEnforcement && canBypass)) {
      throw new BadRequestError({
        message: `Secret approval request '${slug}' needs ${unmetStep.step.requiredApprovals} approval(s) on step ${unmetStep.step.stepNumber} and has ${unmetStep.approvedCount}.`
      });
    }
    const trimmed = bypassReason?.trim() ?? "";
    if (trimmed.length < 10) {
      throw new BadRequestError({
        message: "A bypass reason of at least 10 characters is required to bypass approvals"
      });
    }
    return { isMergedViaBypass: true, bypassReason: trimmed };
  };

  const $writeSecretChangeRequest = async (
    {
      policyId,
      folderId,
      projectId,
      orgId,
      actor,
      actorId,
      commitMessage,
      isReplicated,
      commits,
      commitTags,
      secretImportId,
      importVersions = []
    }: TWriteSecretChangeRequestInput,
    tx: Knex
  ) => {
    // Replicated changes copy secrets already checked in their own folders, see replicatedValues.
    if (!isReplicated) {
      assertSecretValuesWithinSizeLimit(
        commits.filter(({ op }) => op !== SecretOperations.Delete),
        { scope: { projectId } }
      );
    }
    const lockedPolicy = await approvalPolicyDAL.findByIdForShare(policyId, tx);
    const policy = lockedPolicy ? await secretChangePolicyService.findSecretChangePolicyById(policyId, tx) : null;
    if (!policy) {
      throw new NotFoundError({ message: `Secret approval policy with ID '${policyId}' not found` });
    }

    const policySteps = await approvalPolicyDAL.findStepsByPolicyId(policy.id, tx);
    if (!policySteps.length) {
      throw new BadRequestError({
        message: `Secret approval policy '${policy.name}' has no approval step configured. Edit the policy and set its approvers before requesting changes.`
      });
    }

    const requester = await resolveRequester(actor, actorId, tx);

    const approvalRequest = await createApprovalRequestWithSteps(
      {
        projectId,
        organizationId: orgId,
        policyId: policy.id,
        policyType: ApprovalPolicyType.SecretChange,
        policySteps,
        requestData: {},
        status: ApprovalRequestStatus.Open,
        ...requester,
        scopeType: null,
        scopeId: null
      },
      { approvalRequestDAL, approvalRequestStepsDAL, approvalRequestStepEligibleApproversDAL },
      tx
    );

    const secretChangeRequest = await secretChangeRequestDAL.create(
      {
        approvalRequestId: approvalRequest.id,
        folderId,
        slug: alphaNumericNanoId(),
        hasMerged: false,
        commitMessage,
        isReplicated,
        secretImportId
      },
      tx
    );
    if (importVersions.length) {
      await secretChangeRequestDAL.insertImportVersions(
        importVersions.map((line) => ({ ...line, secretChangeId: secretChangeRequest.id })),
        tx
      );
    }

    const approvalCommits = await secretChangeRequestDAL.insertV2Bridge(
      commits.map((commit) => ({ ...commit, secretChangeId: secretChangeRequest.id })),
      tx
    );

    const commitsGroupByKey = groupBy(approvalCommits, (commit) => commit.key);
    const approvalSecretTags = Object.entries(commitTags).flatMap(([key, keyTagIds]) =>
      keyTagIds.map((tagId) => ({ secretId: commitsGroupByKey[key][0].id, tagId }))
    );
    if (approvalSecretTags.length) {
      await secretChangeRequestDAL.insertApprovalSecretV2Tags(approvalSecretTags, tx);
    }

    await eventEmitter.emit(
      [buildSecretChangeRequestEvent(SecretChangeRequestEvent.Requested, { ...approvalRequest, policyId: policy.id })],
      tx
    );

    return { policy, approvalRequest, secretChangeRequest, commits: approvalCommits };
  };

  const generateSecretApprovalRequestV2Bridge: TSecretChangeRequestMethods["generateSecretApprovalRequestV2Bridge"] =
    async (dto) => {
      const { actor, projectId, environment, secretPath, commitMessage, trx, skipPostProcessing } = dto;
      const { folderId, project, commits, commitTagIds, secretKeys } = await buildSecretApprovalCommits(dto);

      const write = (tx: Knex) =>
        $writeSecretChangeRequest(
          {
            policyId: dto.policy.id,
            folderId,
            projectId,
            orgId: project.orgId,
            actor: actor.principal.type,
            actorId: actor.principal.id,
            commitMessage,
            commits: commits.map((commit) => pickApprovalCommitColumns(commit)),
            commitTags: commitTagIds
          },
          tx
        );

      const created = trx ? await write(trx) : await approvalRequestDAL.transaction(write);
      const result = toSecretChangeRequest(created);

      if (!skipPostProcessing) {
        await runSecretChangeRequestSideEffects({
          ...created,
          project,
          environment,
          secretPath,
          secretKeys,
          actor: actor.principal.type,
          actorId: actor.principal.id,
          actorOrgId: actor.org.id,
          tx: trx
        });
      }

      return result;
    };

  const createSecretApprovalRequestV2Bridge: TSecretChangeRequestMethods["createSecretApprovalRequestV2Bridge"] =
    async (dto, trx) => {
      const commitTags = dto.commits.reduce<Record<string, string[]>>((acc, { key, tagIds }) => {
        if (tagIds?.length) acc[key] = [...(acc[key] ?? []), ...tagIds];
        return acc;
      }, {});

      const write = async (tx: Knex) => {
        const policy = await secretChangePolicyService.findSecretChangePolicyById(dto.policy.id, tx);
        if (!policy) {
          throw new NotFoundError({ message: `Secret approval policy with ID '${dto.policy.id}' not found` });
        }
        const project = await projectDAL.findById(policy.projectId, tx);
        if (!project) throw new NotFoundError({ message: `Project with ID '${policy.projectId}' not found` });

        return $writeSecretChangeRequest(
          {
            policyId: policy.id,
            folderId: dto.folderId,
            projectId: project.id,
            orgId: project.orgId,
            actor: dto.actor,
            actorId: dto.actorId,
            commitMessage: dto.commitMessage,
            isReplicated: dto.isReplicated,
            commits: dto.commits.map(({ tagIds, ...commit }) => commit),
            commitTags
          },
          tx
        );
      };

      const created = trx ? await write(trx) : await approvalRequestDAL.transaction(write);
      return toSecretChangeRequest(created);
    };

  const createSecretApprovalSideEffects: TSecretChangeRequestMethods["createSecretApprovalSideEffects"] = async ({
    secretApprovalRequest,
    projectId,
    environment,
    secretPath,
    secretKeys,
    actor,
    actorId,
    actorOrgId,
    tx
  }) => {
    const { approvalRequest, secretChangeRequest } = await $findSecretChangeRequestOrThrow(
      secretApprovalRequest.id,
      tx
    );
    const policy = await $findSecretChangePolicyOrThrow(approvalRequest.policyId, tx);
    const project = await projectDAL.findById(projectId, tx);
    if (!project) throw new NotFoundError({ message: `Project with ID '${projectId}' not found` });

    await runSecretChangeRequestSideEffects({
      approvalRequest,
      secretChangeRequest,
      policy,
      project,
      commits: secretApprovalRequest.commits,
      environment,
      secretPath,
      secretKeys,
      actor,
      actorId,
      actorOrgId,
      tx
    });
  };

  const {
    syncImportPinChangeRequest,
    closeImportPinChangeRequests,
    applyImportPinRequestLines,
    syncMergedImportPins,
    markImportPinRequestClosed,
    formatImportPinCommits,
    findImportPinCommitsBySecretChangeIds
  } = secretChangeRequestSecretImportsFnsFactory({
    approvalRequestDAL,
    approvalPolicyDAL,
    secretChangeRequestDAL,
    secretChangePolicyService,
    projectDAL,
    projectEnvDAL,
    secretImportDAL,
    secretImportVersionDAL,
    auditLogService,
    secretQueueService,
    folderDAL,
    writeSecretChangeRequest: $writeSecretChangeRequest,
    runSecretChangeRequestSideEffects,
    queueChangeRequestWebhook
  });

  const mergeSecretApprovalRequest: TSecretChangeRequestMethods["mergeSecretApprovalRequest"] = async ({
    approvalId,
    actor,
    bypassReason,
    requireApprovals
  }) => {
    const { approvalRequest, secretChangeRequest } = await $findSecretChangeRequestOrThrow(approvalId);
    if (actor.principal.type !== ActorType.USER) throw new BadRequestError({ message: "Must be a user" });

    if (secretChangeRequest.hasMerged) {
      throw new BadRequestError({ message: "This secret approval request has already been merged." });
    }
    if (approvalRequest.status !== ApprovalRequestStatus.Open) {
      throw new BadRequestError({ message: "You can only merge open approval requests" });
    }

    const policy = await $findSecretChangePolicyOrThrow(approvalRequest.policyId);
    const { projectId } = approvalRequest;

    const { permission, steps, userGroupIds } = await $assertCanActOnRequest({
      approvalRequest,
      actor,
      action: "merge"
    });

    const eligibleByStepId = new Map(
      await Promise.all(
        steps.map(async (step) => [step.id, await resolveStepApproverUserIds(step, userGroupMembershipDAL)] as const)
      )
    );
    const isSoftEnforcement = policy.enforcementLevel === EnforcementLevel.Soft;
    const canBypass =
      !policy.bypassers.length ||
      policy.bypassers.some(
        (bypasser) =>
          (bypasser.type === BypasserType.User && bypasser.id === actor.principal.id) ||
          (bypasser.type === BypasserType.Group && userGroupIds.has(bypasser.id))
      );
    const resolveBypass = (request: Pick<TApprovalRequests, "autoApprovedAt">, requestSteps: TRequestSteps) =>
      $resolveMergeBypass({
        unmetStep: request.autoApprovedAt ? undefined : $findUnmetStep(requestSteps, eligibleByStepId),
        slug: secretChangeRequest.slug,
        isSoftEnforcement: isSoftEnforcement && !requireApprovals,
        canBypass,
        bypassReason
      });
    resolveBypass(approvalRequest, steps);

    const project = await requestMemoize(requestMemoKeys.projectFindById(projectId), () =>
      projectDAL.findById(projectId)
    );
    if (!project) throw new NotFoundError({ message: `Project with ID '${projectId}' not found` });
    const folder = await findMergedFolder(projectId, secretChangeRequest.folderId);
    if (!policy.environments.some((env) => env.id === folder.envId)) {
      throw new BadRequestError({
        message: "The policy associated with this secret approval request is not linked to the environment."
      });
    }
    const { secretImportId } = secretChangeRequest;
    const commits = await secretChangeRequestDAL.findBySecretChangeIdBridgeSecretV2(secretChangeRequest.id);
    const { conflicts, creates, updates, deletes } = await detectSecretApprovalCommitConflicts({
      folderId: folder.id,
      commits
    });
    const { secretManager: cipher, blindIndexer } = await prepareSecretWriteCiphers({
      kmsDataKeyService,
      projectId,
      orgId: actor.org.id
    });

    const referenceSyncs: Parameters<TSecretQueueFactory["syncSecrets"]>[0][] = [];
    const merged = await approvalRequestDAL.transaction(async (tx) => {
      if (secretImportId) await folderDAL.lockFoldersForNoKeyUpdate([folder.id], tx);
      const locked = await approvalRequestDAL.findByIdForUpdate(approvalRequest.id, tx);
      if (!locked || locked.status !== ApprovalRequestStatus.Open) {
        throw new BadRequestError({ message: "You can only merge open approval requests" });
      }
      const lockedSteps = await approvalRequestDAL.findStepsByRequestId(approvalRequest.id, tx);
      const bypass = resolveBypass(locked, lockedSteps);

      const mergedImportPins = secretImportId
        ? await applyImportPinRequestLines(
            { secretImportId, secretChangeId: secretChangeRequest.id, folderId: folder.id },
            tx
          )
        : undefined;

      const secrets: TMergedSecretsV2Bridge = !commits.length
        ? { created: [], updated: [], deleted: [] }
        : await applySecretApprovalCommitsV2Bridge({
            projectId,
            folderId: folder.id,
            environment: folder.environmentSlug,
            envId: folder.envId,
            secretPath: folder.path,
            actor: actor.principal.type,
            actorId: actor.principal.id,
            actorOrgId: actor.org.id,
            permission: permission.toAbility(),
            cipher,
            blindIndexer,
            creates,
            updates,
            deletes,
            tx,
            deferredReferenceSyncs: referenceSyncs,
            isReplicated: Boolean(secretChangeRequest.isReplicated)
          });

      const mergedChangeRequest = await secretChangeRequestDAL.updateById(
        secretChangeRequest.id,
        {
          conflicts: JSON.stringify([...conflicts, ...(mergedImportPins?.conflicts ?? [])]),
          hasMerged: true,
          statusChangedByUserId: actor.principal.id,
          bypassReason: bypass.bypassReason
        },
        tx
      );
      const mergedApprovalRequest = await approvalRequestDAL.updateById(
        approvalRequest.id,
        { status: ApprovalRequestStatus.Closed },
        tx
      );
      await secretV2BridgeDAL.invalidateSecretCacheByProjectId(projectId, tx);
      if (bypass.isMergedViaBypass) {
        await eventEmitter.emit(
          [buildSecretChangeRequestEvent(SecretChangeRequestEvent.Bypassed, { ...locked, policyId: policy.id })],
          tx
        );
      }

      return {
        secrets,
        approvalRequest: mergedApprovalRequest,
        secretChangeRequest: mergedChangeRequest,
        bypass,
        importSecretKeys: mergedImportPins?.secretKeys,
        importSource: mergedImportPins?.importSource
      };
    });

    if (secretImportId) {
      await syncMergedImportPins({
        projectId,
        actorOrgId: actor.org.id,
        actor: actor.principal.type,
        actorId: actor.principal.id,
        folder
      });
    } else {
      await syncMergedSecrets({
        projectId,
        actorOrgId: actor.org.id,
        actor: actor.principal.type,
        actorId: actor.principal.id,
        folder,
        secrets: merged.secrets,
        referenceSyncs
      });
    }

    try {
      await queueChangeRequestWebhook({
        action: ChangeRequestWebhookAction.Merged,
        approvalRequest: merged.approvalRequest,
        secretChangeRequest: merged.secretChangeRequest,
        policy,
        project,
        environment: folder.environmentSlug,
        environmentName: folder.environmentName,
        secretPath: folder.path,
        isBypassed: merged.bypass.isMergedViaBypass
      });
    } catch (error) {
      logger.error(
        error,
        `Failed to queue change request webhook [requestId=${approvalRequest.id}] [action=${ChangeRequestWebhookAction.Merged}]`
      );
    }

    if (merged.bypass.isMergedViaBypass) {
      await notifySecretApprovalBypass({
        project,
        environmentName: folder.environmentName,
        secretPath: folder.path,
        actorId: actor.principal.id,
        approverUserIds: unique(policy.userApprovers.map((approver) => approver.userId))
      });
    }

    return {
      secrets: merged.secrets,
      approval: toSecretChangeRequest({
        policy,
        approvalRequest: merged.approvalRequest,
        secretChangeRequest: merged.secretChangeRequest,
        commits: commits.map(toSecretChangeRequestCommit)
      }),
      projectId,
      secretMutationEvents: buildSecretMutationEvents({
        environment: folder.environmentSlug,
        secretPath: folder.path,
        secrets: merged.secrets
      }),
      mergedImport: secretImportId
        ? {
            secretImportId,
            environment: folder.environmentSlug,
            secretPath: folder.path,
            secretKeys: merged.importSecretKeys ?? [],
            ...merged.importSource
          }
        : undefined,
      isMergedViaBypass: merged.bypass.isMergedViaBypass,
      requestedByActor: buildRequestedByActor({
        committerUserId: approvalRequest.requesterId,
        committerUser: { email: approvalRequest.requesterEmail, username: approvalRequest.requesterEmail },
        committerIdentity: approvalRequest.machineIdentityId
          ? { identityId: approvalRequest.machineIdentityId, name: approvalRequest.requesterName }
          : null
      })
    };
  };

  const reviewApproval: TSecretChangeRequestMethods["reviewApproval"] = async ({
    approvalId,
    actor,
    status,
    comment
  }) => {
    const { approvalRequest, secretChangeRequest } = await $findSecretChangeRequestOrThrow(approvalId);
    if (actor.principal.type !== ActorType.USER) throw new BadRequestError({ message: "Must be a user" });

    if (approvalRequest.status !== ApprovalRequestStatus.Open) {
      throw new BadRequestError({ message: "You can only review open approval requests" });
    }

    const policy = await $findSecretChangePolicyOrThrow(approvalRequest.policyId);
    if (!policy.allowedSelfApprovals && actor.principal.id === approvalRequest.requesterId) {
      throw new BadRequestError({
        message: "Failed to review secret approval request. Users are not authorized to review their own request."
      });
    }

    const { currentStep, steps } = await $assertCanActOnRequest({
      approvalRequest,
      actor,
      action: "review"
    });

    const decision =
      status === ApprovalStatus.APPROVED
        ? ApprovalRequestApprovalDecision.Approved
        : ApprovalRequestApprovalDecision.Rejected;
    const eligibleByStepId = new Map(
      await Promise.all(
        steps.map(async (step) => [step.id, await resolveStepApproverUserIds(step, userGroupMembershipDAL)] as const)
      )
    );

    const review = await approvalRequestDAL.transaction(async (tx) => {
      const locked = await approvalRequestDAL.findByIdForUpdate(approvalRequest.id, tx);
      if (!locked || locked.status !== ApprovalRequestStatus.Open) {
        throw new BadRequestError({ message: "You can only review open approval requests" });
      }
      const $isFullyApproved = async () =>
        !$findUnmetStep(await approvalRequestDAL.findStepsByRequestId(locked.id, tx), eligibleByStepId);
      const wasFullyApproved = Boolean(locked.autoApprovedAt) || (await $isFullyApproved());
      const previous = await approvalRequestApprovalsDAL.findOne(
        { stepId: currentStep.id, approverUserId: actor.principal.id },
        tx
      );

      const upserted = await upsertApprovalRequestStepDecision(
        { stepId: currentStep.id, approverUserId: actor.principal.id, decision, comment },
        { approvalRequestApprovalsDAL },
        tx
      );
      if (decision === ApprovalRequestApprovalDecision.Rejected && locked.autoApprovedAt) {
        // a decision that is rejected takes precedence, even when a request is auto-approved
        await approvalRequestDAL.updateById(approvalRequest.id, { autoApprovedAt: null }, tx);
      }

      const request = { ...locked, policyId: policy.id };
      if (decision === ApprovalRequestApprovalDecision.Rejected) {
        // Rejecting again, such as to change the comment, is not a new rejection.
        if (previous?.decision !== ApprovalRequestApprovalDecision.Rejected) {
          await eventEmitter.emit([buildSecretChangeRequestEvent(SecretChangeRequestEvent.Rejected, request)], tx);
        }
      } else if (!wasFullyApproved && (await $isFullyApproved())) {
        await eventEmitter.emit([buildSecretChangeRequestEvent(SecretChangeRequestEvent.Approved, request)], tx);
      }
      return upserted;
    });

    try {
      const { projectId } = approvalRequest;
      const project = await requestMemoize(requestMemoKeys.projectFindById(projectId), () =>
        projectDAL.findById(projectId)
      );
      const [folder] = await requestMemoize(
        requestMemoKeys.folderSecretPath(projectId, secretChangeRequest.folderId),
        () => folderDAL.findSecretPathByFolderIds(projectId, [secretChangeRequest.folderId])
      );
      if (project && folder) {
        await queueChangeRequestWebhook({
          action: ChangeRequestWebhookAction.Reviewed,
          approvalRequest,
          secretChangeRequest,
          policy,
          project,
          environment: folder.environmentSlug,
          environmentName: folder.environmentName,
          secretPath: folder.path
        });
      } else {
        logger.warn(
          `Skipping change request webhook, project or folder not found [requestId=${approvalRequest.id}] [action=${ChangeRequestWebhookAction.Reviewed}]`
        );
      }
    } catch (error) {
      logger.error(
        error,
        `Failed to queue change request webhook [requestId=${approvalRequest.id}] [action=${ChangeRequestWebhookAction.Reviewed}]`
      );
    }

    return { ...toSecretChangeRequestReview(review, approvalRequest.id), projectId: approvalRequest.projectId };
  };

  const updateApprovalStatus: TSecretChangeRequestMethods["updateApprovalStatus"] = async ({
    approvalId,
    actor,
    status
  }) => {
    const plan = await licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.SecretApproval) && status === RequestState.Open) {
      throw new BadRequestError({
        message:
          "Failed to update secret approval request due to plan restriction. Upgrade plan to update secret approval request."
      });
    }

    const { approvalRequest, secretChangeRequest } = await $findSecretChangeRequestOrThrow(approvalId);
    if (actor.principal.type !== ActorType.USER) throw new BadRequestError({ message: "Must be a user" });

    const policy = await $findSecretChangePolicyOrThrow(approvalRequest.policyId);
    await $assertCanActOnRequest({ approvalRequest, actor, action: "update" });

    const alreadyInStatusMessage =
      status === RequestState.Open ? "Approval request is already open" : "Approval request is already closed";
    if (secretChangeRequest.hasMerged) throw new BadRequestError({ message: "Approval request has been merged" });
    if (approvalRequest.status === status) throw new BadRequestError({ message: alreadyInStatusMessage });

    const { secretImportId } = secretChangeRequest;
    if (secretImportId && status === RequestState.Open) {
      throw new BadRequestError({
        message:
          "Change requests that update a secret import cannot be reopened. A new request opens the next time the import's source changes.",
        name: "ReopenImportChangeRequest"
      });
    }
    const updated = await approvalRequestDAL.transaction(async (tx) => {
      if (secretImportId) await folderDAL.lockFoldersForNoKeyUpdate([secretChangeRequest.folderId], tx);
      const lockedPolicy = await approvalPolicyDAL.findByIdForShare(policy.id, tx);
      if (!lockedPolicy) throw new BadRequestError({ message: POLICY_DELETED_MESSAGE });

      const locked = await approvalRequestDAL.findByIdForUpdate(approvalRequest.id, tx);
      if (!locked || locked.status !== approvalRequest.status) {
        throw new BadRequestError({ message: alreadyInStatusMessage });
      }
      if (locked.policyId !== policy.id) throw new BadRequestError({ message: POLICY_DELETED_MESSAGE });
      const lockedChangeRequest = await secretChangeRequestDAL.findOne({ approvalRequestId: approvalRequest.id }, tx);
      if (!lockedChangeRequest || lockedChangeRequest.hasMerged) {
        throw new BadRequestError({ message: "Approval request has been merged" });
      }

      // a closed request does not block folder renames, so its folder may now sit under a path its policy no longer
      // covers. the folder lock makes a concurrent rename wait, so the path checked here is the one the request keeps.
      if (status === RequestState.Open) {
        await folderDAL.lockFoldersForUpdate([lockedChangeRequest.folderId], tx);
        const [folder] = await folderDAL.findSecretPathByFolderIds(
          approvalRequest.projectId,
          [lockedChangeRequest.folderId],
          tx
        );
        const currentPolicy = folder
          ? await secretChangePolicyService.getSecretApprovalPolicy(
              approvalRequest.projectId,
              folder.environmentSlug,
              folder.path,
              tx
            )
          : undefined;
        if (currentPolicy?.id !== policy.id) {
          throw new BadRequestError({
            message: folder
              ? `This change request cannot be reopened because its folder is now at path "${folder.path}", which the change policy "${policy.name}" no longer covers. Create a new change request instead.`
              : "This change request cannot be reopened because its folder no longer exists. Create a new change request instead.",
            name: "ReopenChangeRequestPolicyChanged"
          });
        }
      }

      const updatedApprovalRequest = await approvalRequestDAL.updateById(approvalRequest.id, { status }, tx);
      const updatedChangeRequest = await secretChangeRequestDAL.updateById(
        lockedChangeRequest.id,
        { statusChangedByUserId: actor.principal.id },
        tx
      );
      if (secretImportId) await markImportPinRequestClosed({ secretImportId }, tx);
      return { approvalRequest: updatedApprovalRequest, secretChangeRequest: updatedChangeRequest };
    });

    const action =
      status === RequestState.Open ? ChangeRequestWebhookAction.Reopened : ChangeRequestWebhookAction.Closed;
    try {
      const project = await projectDAL.findById(approvalRequest.projectId);
      const [folder] = await folderDAL.findSecretPathByFolderIds(approvalRequest.projectId, [
        secretChangeRequest.folderId
      ]);
      if (project && folder) {
        await queueChangeRequestWebhook({
          action,
          approvalRequest: updated.approvalRequest,
          secretChangeRequest: updated.secretChangeRequest,
          policy,
          project,
          environment: folder.environmentSlug,
          environmentName: folder.environmentName,
          secretPath: folder.path
        });
      } else {
        logger.warn(
          `Skipping change request webhook, project or folder not found [requestId=${approvalRequest.id}] [action=${action}]`
        );
      }
    } catch (error) {
      logger.error(
        error,
        `Failed to queue change request webhook [requestId=${approvalRequest.id}] [action=${action}]`
      );
    }

    return { ...toSecretChangeRequestBase(updated), policyId: policy.id, projectId: approvalRequest.projectId };
  };

  const $wasOpenedByUser = (approvalRequest: Pick<TApprovalRequests, "requesterId">, actor: TActorInput["actor"]) =>
    actor.principal.type === ActorType.USER && approvalRequest.requesterId === actor.principal.id;

  const $toReviewState = (steps: TRequestSteps, userIdsByGroupId: Record<string, string[]>): TReviewState => {
    const eligibleByStepId = new Map(
      steps.map((step) => [step.id, new Set(resolveActorUserIds(step.approvers, userIdsByGroupId))])
    );
    return {
      hasRejectedReview: steps.some((step) =>
        step.approvals.some((approval) => approval.decision === ApprovalRequestApprovalDecision.Rejected)
      ),
      isApprovedByReviewers: steps.length > 0 && !$findUnmetStep(steps, eligibleByStepId)
    };
  };

  const $readReviewState = async (approvalRequestId: string, tx?: Knex) => {
    const steps = await approvalRequestDAL.findStepsByRequestId(approvalRequestId, tx);
    const groupIds = unique(
      steps
        .flatMap((step) => step.approvers)
        .filter(isGroupActor)
        .map((actorRef) => actorRef.id)
    );
    const groupMembers = groupIds.length
      ? await userGroupMembershipDAL.find({ $in: { groupId: groupIds } }, { tx })
      : [];
    return $toReviewState(steps, groupUserIdsByGroupId(groupMembers));
  };

  const $findAutoApprovalBlocker = (
    approvalRequest: Pick<
      TApprovalRequests,
      "status" | "autoApprovedAt" | "autoApprovalEvidence" | "requesterId" | "machineIdentityId"
    >,
    secretChangeRequest: Pick<TSecretChangeRequests, "hasMerged">,
    { hasRejectedReview, isApprovedByReviewers }: TReviewState
  ) => {
    if (secretChangeRequest.hasMerged) return "This secret approval request has already been merged.";
    if (approvalRequest.status !== ApprovalRequestStatus.Open) {
      return "Only open secret approval requests can be auto-approved. Reopen the request first.";
    }
    if (approvalRequest.autoApprovedAt) {
      return "This secret approval request is already auto-approved. Merge it to apply its changes.";
    }
    if (isApprovedByReviewers) {
      return "This secret approval request already has the approvals it needs. Merge it to apply its changes.";
    }
    if (hasRejectedReview) {
      return "An approver rejected this secret approval request, so it can't be auto-approved. It needs a review from its approvers.";
    }
    if (approvalRequest.autoApprovalEvidence) {
      return "This secret approval request was already checked against its auto-approval rules and none approved it, so it needs a review from its approvers.";
    }
    if (approvalRequest.machineIdentityId) {
      return "Requests opened by a machine identity can't be auto-approved, so this request needs a review from its approvers.";
    }
    if (!approvalRequest.requesterId) {
      return "The user who opened this secret approval request no longer exists, so it can't be auto-approved.";
    }
    return null;
  };

  const $runAutoApproval = async ({
    approvalRequest,
    secretChangeRequest,
    policy,
    stored,
    values,
    db
  }: {
    approvalRequest: TApprovalRequests;
    secretChangeRequest: TSecretChangeRequests;
    policy: TSecretChangePolicy;
    stored: TStoredAutoApproval;
    values: TAutoApprovalInputValue[];
    db?: Knex;
  }): Promise<TSecretChangeRequestAutoApprovalResult> => {
    const { projectId, organizationId: orgId } = approvalRequest;
    const { requesterId } = approvalRequest;
    const [folder] = await folderDAL.findSecretPathByFolderIds(projectId, [secretChangeRequest.folderId], db);
    if (!folder || !requesterId) {
      throw new BadRequestError({
        message: "This secret approval request can't be auto-approved because its folder or requester no longer exists."
      });
    }

    const parsedInputs = await autoApprovalService.parseInputValues({ stored, values, orgId, projectId });
    const changes = await secretChangeRequestDAL.findCommitSummariesBySecretChangeId(secretChangeRequest.id, db);
    const requesterEmail = approvalRequest.requesterEmail || null;

    const evidence = await autoApprovalService.evaluate({
      stored,
      parsedInputs,
      isRecordUsed: (record) =>
        approvalRequestDAL.hasAutoApprovedRequestLinkingRecord({ policyId: policy.id, ...record }, db),
      orgId,
      projectId,
      requesterId,
      tx: db,
      ctx: {
        requester: { email: requesterEmail },
        request: {
          policyType: ApprovalPolicyType.SecretChange,
          policyName: policy.name,
          requester: { name: approvalRequest.requesterName || null, email: requesterEmail },
          justification: secretChangeRequest.commitMessage ?? null,
          duration: null,
          details: { environment: folder.environmentSlug, secretPath: folder.path, changes }
        },
        changeRequestedAt: approvalRequest.createdAt
      }
    });

    const updated = await approvalRequestDAL.transaction(async (tx) => {
      const lockedPolicy = await approvalPolicyDAL.findByIdForShare(policy.id, tx);
      const locked = await approvalRequestDAL.findByIdForUpdate(approvalRequest.id, tx);
      const lockedChangeRequest = await secretChangeRequestDAL.findOne({ approvalRequestId: approvalRequest.id }, tx);
      if (!locked || !lockedChangeRequest) {
        throw new NotFoundError({ message: `Secret approval request with ID '${approvalRequest.id}' not found` });
      }
      if (!lockedPolicy || locked.policyId !== policy.id)
        throw new BadRequestError({ message: POLICY_DELETED_MESSAGE });
      const blocker = $findAutoApprovalBlocker(
        locked,
        lockedChangeRequest,
        await $readReviewState(approvalRequest.id, tx)
      );
      if (blocker) throw new BadRequestError({ message: blocker });

      if (evidence.approvedByRuleId) {
        const current = (await autoApprovalService.findByPolicyIds([policy.id], tx)).get(policy.id);
        if (!current?.rules.some((rule) => rule.id === evidence.approvedByRuleId)) {
          throw new BadRequestError({
            message: `The auto-approval rules of secret approval policy '${policy.name}' changed while this request was being checked. Submit it again.`
          });
        }
        await claimUnusedAutoApprovalRecords(
          { policyId: policy.id, evidence, isRecordUsed: approvalRequestDAL.hasAutoApprovedRequestLinkingRecord },
          tx
        );
      }

      const updatedApprovalRequest = await approvalRequestDAL.updateById(
        approvalRequest.id,
        { autoApprovalEvidence: evidence, ...(evidence.approvedByRuleId && { autoApprovedAt: new Date() }) },
        tx
      );
      if (evidence.approvedByRuleId) {
        await eventEmitter.emit(
          [buildSecretChangeRequestEvent(SecretChangeRequestEvent.Approved, { ...locked, policyId: policy.id })],
          tx
        );
      }
      return { approvalRequest: updatedApprovalRequest, secretChangeRequest: lockedChangeRequest };
    });

    return {
      approval: { ...toSecretChangeRequestBase(updated), policyId: policy.id },
      projectId,
      orgId,
      isApproved: Boolean(evidence.approvedByRuleId),
      autoApprovedAt: updated.approvalRequest.autoApprovedAt ?? null,
      auditMetadata: buildAutoApprovalAuditMetadata({ ...updated, evidence })
    };
  };

  const submitAutoApproval: TSecretChangeRequestMethods["submitAutoApproval"] = async ({
    approvalId,
    actor,
    autoApprovalInputs
  }) => {
    const { approvalRequest, secretChangeRequest } = await $findSecretChangeRequestOrThrow(approvalId);
    if (approvalRequest.organizationId !== actor.org.id) {
      throw new NotFoundError({ message: `Secret approval request with ID '${approvalId}' not found` });
    }
    await secretsPermissionService.getSecretsPermission({ actor, projectId: approvalRequest.projectId });
    if (!$wasOpenedByUser(approvalRequest, actor)) {
      throw new ForbiddenRequestError({
        message: "Only the user who opened this secret approval request can submit it for auto-approval."
      });
    }

    const blocker = $findAutoApprovalBlocker(
      approvalRequest,
      secretChangeRequest,
      await $readReviewState(approvalRequest.id)
    );
    if (blocker) throw new BadRequestError({ message: blocker });

    const policy = await $findSecretChangePolicyOrThrow(approvalRequest.policyId);
    const stored = (await autoApprovalService.findByPolicyIds([policy.id])).get(policy.id);
    if (!stored?.rules.length) {
      throw new BadRequestError({
        message: `Secret approval policy '${policy.name}' has no auto-approval rules, so this request needs a review from its approvers.`
      });
    }
    if (!autoApprovalInputs.some((input) => input.value) && !autoApprovalService.hasRuleWithoutInputs(stored)) {
      throw new BadRequestError({
        message: `Every auto-approval rule of secret approval policy '${policy.name}' checks a request form field, such as a Jira ticket. Enter one and submit again.`
      });
    }

    const primary = secretChangeRequestDAL.primaryNode();
    return $runAutoApproval({
      approvalRequest,
      secretChangeRequest,
      policy,
      stored,
      values: autoApprovalInputs,
      db: primary
    });
  };

  const getSecretApprovalDetails: TSecretChangeRequestMethods["getSecretApprovalDetails"] = async ({ id, actor }) => {
    if (actor.principal.type === ActorType.SERVICE) throw new BadRequestError({ message: "Cannot use service token" });

    const { approvalRequest, secretChangeRequest } = await $findSecretChangeRequestOrThrow(id);
    const { projectId } = approvalRequest;
    const [folder] = await folderDAL.findSecretPathByFolderIds(projectId, [secretChangeRequest.folderId]);
    if (!folder) throw new NotFoundError({ message: `Secret approval request with ID '${id}' not found` });

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    const steps = await approvalRequestDAL.findStepsByRequestId(approvalRequest.id);
    const policy = approvalRequest.policyId
      ? await secretChangePolicyService.findSecretChangePolicyById(approvalRequest.policyId)
      : undefined;
    const bypassers = policy?.bypassers ?? [];
    const groupIds = unique(
      [...steps.flatMap((step) => step.approvers), ...bypassers].filter(isGroupActor).map((actorRef) => actorRef.id)
    );
    const groupMembers = groupIds.length ? await userGroupMembershipDAL.find({ $in: { groupId: groupIds } }) : [];
    const userIdsByGroupId = groupUserIdsByGroupId(groupMembers);
    // The approvers are the ones recorded on the request's steps when it was opened, which is what reviews and
    // merges are gated on and what remains once the policy has been deleted.
    const approverUserIds = resolveActorUserIds(
      steps.flatMap((step) => step.approvers),
      userIdsByGroupId
    );
    const bypasserUserIds = resolveActorUserIds(bypassers, userIdsByGroupId);
    const isReviewer = approverUserIds.includes(actor.principal.id);

    const canReadApprovalRequests = permission.can({
      action: ProjectPermissionSecretApprovalRequestActions.Read,
      subject: ProjectPermissionSub.SecretApprovalRequest
    });
    if (
      !canReadApprovalRequests &&
      !permission.hasRole({ slug: ProjectMembershipRole.Admin }) &&
      approvalRequest.requesterId !== actor.principal.id &&
      approvalRequest.machineIdentityId !== actor.principal.id &&
      !isReviewer
    ) {
      throw new ForbiddenRequestError({ message: "User has insufficient privileges" });
    }

    const project = await projectDAL.findById(projectId);
    if (!project) throw new NotFoundError({ message: `Project with ID '${projectId}' not found` });

    const reviews = steps.flatMap((step) => step.approvals);
    const userIds = unique(
      [
        ...approverUserIds,
        ...bypasserUserIds,
        ...reviews.map((review) => review.approverUserId),
        secretChangeRequest.statusChangedByUserId,
        approvalRequest.requesterId
      ].filter((userId): userId is string => Boolean(userId))
    );
    const [users, memberships] = userIds.length
      ? await Promise.all([
          userDAL.find({ $in: { id: userIds } }),
          membershipUserDAL.find({
            scope: AccessScope.Organization,
            scopeOrgId: project.orgId,
            $in: { actorUserId: userIds }
          })
        ])
      : [[], []];
    const usersById = new Map(users.map((user) => [user.id, user]));
    const membershipActiveByUserId = new Map(
      memberships.flatMap((membership) =>
        membership.actorUserId ? [[membership.actorUserId, membership.isActive] as const] : []
      )
    );
    const findUser = (userId: string): TApprovalRequestUser | undefined => {
      const user = usersById.get(userId);
      return user ? toApprovalRequestUser(user) : undefined;
    };
    const withOrgMembership = (user: TApprovalRequestUser) => ({
      ...user,
      isOrgMembershipActive: membershipActiveByUserId.get(user.userId) ?? null
    });

    const policySummary: TSecretChangeRequestPolicySummary = policy
      ? {
          id: policy.id,
          name: policy.name,
          approvals: steps[0]?.requiredApprovals ?? 1,
          secretPath: policy.secretPath ?? null,
          enforcementLevel: policy.enforcementLevel,
          allowedSelfApprovals: policy.allowedSelfApprovals,
          deletedAt: null
        }
      : toDeletedSecretChangePolicyStub(approvalRequest, steps);

    const commits = await secretChangeRequestDAL.findBySecretChangeIdBridgeSecretV2(secretChangeRequest.id);
    const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });
    const importPinCommits = secretChangeRequest.secretImportId
      ? await formatImportPinCommits({
          secretChangeId: secretChangeRequest.id,
          projectId,
          decryptor,
          permission,
          isReviewer,
          isRequestOpen: approvalRequest.status === ApprovalRequestStatus.Open
        })
      : [];

    const isOpener = $wasOpenedByUser(approvalRequest, actor);
    const canViewAutoApprovalResults = isReviewer || permission.hasRole({ slug: ProjectMembershipRole.Admin });
    const storedAutoApproval =
      policy && isOpener ? (await autoApprovalService.findByPolicyIds([policy.id])).get(policy.id) : undefined;
    const canSubmitAutoApproval = Boolean(
      storedAutoApproval?.rules.length &&
      !$findAutoApprovalBlocker(approvalRequest, secretChangeRequest, $toReviewState(steps, userIdsByGroupId))
    );
    const autoApprovalInputs =
      canSubmitAutoApproval && storedAutoApproval ? await autoApprovalService.getInputDetails(storedAutoApproval) : [];
    const lastAutoApprovalCheck = toAutoApprovalOutcome(approvalRequest);
    const isAutoApprovalInputRequired =
      canSubmitAutoApproval && !autoApprovalService.hasRuleWithoutInputs(storedAutoApproval);
    const autoApprovalInputsRequiredTogether =
      canSubmitAutoApproval && autoApprovalService.areInputsRequiredTogether(storedAutoApproval);
    let autoApproval: TAutoApprovalOutcome | undefined;
    if (canViewAutoApprovalResults) {
      autoApproval = toAutoApprovalOutcome(approvalRequest, { hideAi: isOpener }) ?? undefined;
    } else if (approvalRequest.autoApprovedAt) {
      autoApproval = { approvedAt: approvalRequest.autoApprovedAt, approvedByRuleId: null, inputs: [], rules: [] };
    }

    return {
      ...toSecretChangeRequestBase({ approvalRequest, secretChangeRequest }),
      projectId,
      environment: folder.environmentSlug,
      secretPath: folder.path,
      policy: {
        ...policySummary,
        isAutoApprovalInputRequired,
        autoApprovalInputsRequiredTogether,
        approvers: approverUserIds.flatMap((userId) => {
          const user = findUser(userId);
          return user ? [withOrgMembership(user)] : [];
        }),
        bypassers: bypasserUserIds.flatMap((userId) => {
          const user = findUser(userId);
          return user ? [user] : [];
        })
      },
      statusChangedByUser: secretChangeRequest.statusChangedByUserId
        ? findUser(secretChangeRequest.statusChangedByUserId)
        : undefined,
      committerUser: approvalRequest.requesterId
        ? (findUser(approvalRequest.requesterId) ?? {
            userId: approvalRequest.requesterId,
            email: approvalRequest.requesterEmail,
            username: approvalRequest.requesterEmail,
            firstName: approvalRequest.requesterName,
            lastName: null
          })
        : null,
      committerIdentity: approvalRequest.machineIdentityId
        ? { identityId: approvalRequest.machineIdentityId, name: approvalRequest.requesterName }
        : null,
      reviewers: reviews.flatMap((review) => {
        const user = findUser(review.approverUserId);
        return user
          ? [
              {
                ...withOrgMembership(user),
                status: review.decision,
                comment: review.comment ?? "",
                createdAt: review.createdAt ?? new Date()
              }
            ]
          : [];
      }),
      commits: [
        ...formatSecretApprovalCommitsV2Bridge({
          commits,
          decryptor,
          canReadSecretValue: buildSecretApprovalCommitValueAccess({
            permission,
            isReviewer,
            isRequestOpen: approvalRequest.status === ApprovalRequestStatus.Open,
            environment: folder.environmentSlug,
            secretPath: folder.path
          })
        }),
        ...importPinCommits
      ],
      autoApproval,
      canSubmitAutoApproval,
      hasFailedAutoApproval: Boolean(lastAutoApprovalCheck && !lastAutoApprovalCheck.approvedByRuleId),
      autoApprovalInputs
    };
  };

  const listSecretChangeRequests: TSecretChangeRequestMethods["listSecretChangeRequests"] = async ({
    viewerUserId,
    ...filter
  }) => {
    const { rows, totalCount } = await secretChangeRequestDAL.findByProjectId(filter);
    if (!rows.length) return { approvals: [], totalCount };

    const autoApprovalPolicyIds = unique(
      rows.flatMap((row) =>
        viewerUserId && row.requesterId === viewerUserId && row.policyId && row.status === ApprovalRequestStatus.Open
          ? [row.policyId]
          : []
      )
    );
    const [stepsByRequestId, commits, importPinCommits, bypassersByPolicyId, autoApprovalByPolicyId] =
      await Promise.all([
        approvalRequestDAL.findStepsByRequestIds(rows.map((row) => row.id)),
        secretChangeRequestDAL.findCommitsBySecretChangeIds(rows.map((row) => row.secretChangeId)),
        findImportPinCommitsBySecretChangeIds(rows.flatMap((row) => (row.secretImportId ? [row.secretChangeId] : []))),
        approvalPolicyDAL.findBypassersByPolicyIds(
          unique(rows.map((row) => row.policyId).filter((policyId): policyId is string => Boolean(policyId)))
        ),
        autoApprovalPolicyIds.length
          ? autoApprovalService.findByPolicyIds(autoApprovalPolicyIds)
          : new Map<string, TStoredAutoApproval>()
      ]);
    const steps = Object.values(stepsByRequestId).flat();
    const groupIds = unique(
      [...steps.flatMap((step) => step.approvers), ...Object.values(bypassersByPolicyId).flat()]
        .filter(isGroupActor)
        .map((actorRef) => actorRef.id)
    );
    const groupMembers = groupIds.length ? await userGroupMembershipDAL.find({ $in: { groupId: groupIds } }) : [];
    const userIdsByGroupId = groupUserIdsByGroupId(groupMembers);
    const commitsBySecretChangeId = groupBy([...commits, ...importPinCommits], (commit) => commit.secretChangeId);

    return {
      approvals: rows.map((row) =>
        toSecretChangeRequestListItem({
          row,
          steps: stepsByRequestId[row.id] ?? [],
          commits: commitsBySecretChangeId[row.secretChangeId] ?? [],
          bypassers: row.policyId ? (bypassersByPolicyId[row.policyId] ?? []) : [],
          userIdsByGroupId,
          canSubmitAutoApproval: Boolean(
            viewerUserId &&
            row.requesterId === viewerUserId &&
            row.policyId &&
            autoApprovalByPolicyId.get(row.policyId)?.rules.length &&
            !$findAutoApprovalBlocker(row, row, $toReviewState(stepsByRequestId[row.id] ?? [], userIdsByGroupId))
          )
        })
      ),
      totalCount
    };
  };

  const countSecretChangeRequests: TSecretChangeRequestMethods["countSecretChangeRequests"] = ({
    projectId,
    userId,
    policyId
  }) => secretChangeRequestDAL.countByProjectId(projectId, userId, policyId);

  const $resolveRequestAccessFilter = async ({ projectId, actor }: Pick<TListApprovalsDTO, "projectId" | "actor">) => {
    if (actor.principal.type === ActorType.SERVICE) throw new BadRequestError({ message: "Cannot use service token" });

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    const canReadAllApprovalRequests = permission.can({
      action: ProjectPermissionSecretApprovalRequestActions.Read,
      subject: ProjectPermissionSub.SecretApprovalRequest
    });
    return canReadAllApprovalRequests ? undefined : actor.principal.id;
  };

  const requestCount = async ({ projectId, policyId, ...actorDto }: TApprovalRequestCountDTO) => {
    const userId = await $resolveRequestAccessFilter({ projectId, ...actorDto });
    return countSecretChangeRequests({ projectId, userId, policyId });
  };

  const getSecretApprovals = async ({
    projectId,
    actor,
    status,
    environment,
    committer,
    limit = 20,
    offset = 0,
    search,
    orderBy,
    orderDirection
  }: TListApprovalsDTO) => {
    const userId = await $resolveRequestAccessFilter({ projectId, actor });

    const page = await listSecretChangeRequests({
      projectId,
      committer,
      environment,
      status,
      userId,
      search,
      orderBy,
      orderDirection,
      limit,
      offset,
      viewerUserId: actor.principal.type === ActorType.USER ? actor.principal.id : undefined
    });

    const folderIds = unique(page.approvals.map((el) => el.folderId));
    const folders = folderIds.length ? await folderDAL.findSecretPathByFolderIds(projectId, folderIds) : [];
    const folderById = groupByUnique(
      folders.filter((el) => el !== undefined),
      (el) => el.id
    );

    return {
      ...page,
      approvals: page.approvals.map((el) => ({
        ...el,
        secretPath: folderById[el.folderId]?.path ?? "/"
      }))
    };
  };

  return {
    findFolderIdsWithOpenRequests,
    generateSecretApprovalRequestV2Bridge,
    createSecretApprovalRequestV2Bridge,
    createSecretApprovalSideEffects,
    mergeSecretApprovalRequest,
    reviewApproval,
    updateApprovalStatus,
    submitAutoApproval,
    getSecretApprovalDetails,
    getSecretApprovals,
    requestCount,
    syncImportPinChangeRequest,
    closeImportPinChangeRequests
  };
};
