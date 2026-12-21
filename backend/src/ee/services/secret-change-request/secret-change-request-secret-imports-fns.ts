import { Knex } from "knex";

import { TApprovalRequests, TProjects, TSecretChangeRequests } from "@app/db/schemas";
import { EventType, SecretApprovalEvent } from "@app/ee/services/audit-log/audit-log-types";
import { ProjectEvents } from "@app/ee/services/project-events/project-events-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { unique } from "@app/lib/fn";
import { runAfterCommit } from "@app/lib/knex";
import { logger } from "@app/lib/logger";
import { ApprovalRequestStatus } from "@app/services/approval-policy/approval-policy-enums";
import { applyImportPinLines, toCommitOperation } from "@app/services/secret-import-version/secret-import-version-fns";
import {
  ImportPinLineOp,
  PINS_AWAITING_APPROVAL_STATUS,
  PINS_CHANGE_REQUEST_CLOSED_STATUS
} from "@app/services/secret-import-version/secret-import-version-types";
import { ChangeRequestWebhookAction } from "@app/services/webhook/webhook-types";

import { TSecretChangePolicy } from "../secret-change-policy/secret-change-policy-types";
import {
  buildSecretApprovalCommitValueAccess,
  formatImportPinLinesAsCommits
} from "./secret-change-request-details-fns";
import { TSecretChangeRequestFnsFactory } from "./secret-change-request-fns";
import { buildRequestedByActor, TSecretApprovalCommitConflict } from "./secret-change-request-merge-fns";
import {
  ImportPinChangeRequestOutcome,
  TSecretChangeRequestImportVersionInput,
  TSecretChangeRequestMethods,
  TSecretChangeRequestServiceFactoryDep,
  TWriteSecretChangeRequestInput
} from "./secret-change-request-types";

type TSecretChangeRequestSecretImportsFnsFactoryDep = Pick<
  TSecretChangeRequestServiceFactoryDep,
  | "approvalRequestDAL"
  | "approvalPolicyDAL"
  | "secretChangeRequestDAL"
  | "secretChangePolicyService"
  | "projectDAL"
  | "projectEnvDAL"
  | "secretImportDAL"
  | "secretImportVersionDAL"
  | "auditLogService"
  | "secretQueueService"
> & {
  folderDAL: Pick<TSecretChangeRequestServiceFactoryDep["folderDAL"], "findSecretPathByFolderIds">;
  writeSecretChangeRequest: (
    input: TWriteSecretChangeRequestInput,
    tx: Knex
  ) => Promise<{
    approvalRequest: TApprovalRequests;
    secretChangeRequest: TSecretChangeRequests;
    policy: TSecretChangePolicy;
  }>;
  runSecretChangeRequestSideEffects: TSecretChangeRequestFnsFactory["runSecretChangeRequestSideEffects"];
  queueChangeRequestWebhook: TSecretChangeRequestFnsFactory["queueChangeRequestWebhook"];
};

type TOpenImportPinRequest = { secretChangeId: string; approvalRequestId: string };

type TAnnounceImportPinChangeRequest = {
  approvalRequest: TApprovalRequests;
  secretChangeRequest: TSecretChangeRequests;
  policy: TSecretChangePolicy;
  project: TProjects;
  projectId: string;
  environment: string;
  secretPath: string;
  secretImportId: string;
  actor: ActorType;
  actorId: string;
  actorOrgId: string;
};

const toLineKey = (line: TSecretChangeRequestImportVersionInput) =>
  `${line.op}:${line.fromSecretVersionId ?? ""}:${line.toSecretVersionId ?? ""}`;

const toSecretKeys = (lines: { secretKey: string | null }[]) =>
  unique(lines.flatMap(({ secretKey }) => (secretKey ? [secretKey] : [])));

export type TSecretChangeRequestSecretImportsFnsFactory = ReturnType<typeof secretChangeRequestSecretImportsFnsFactory>;

export const secretChangeRequestSecretImportsFnsFactory = ({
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
  writeSecretChangeRequest,
  runSecretChangeRequestSideEffects,
  queueChangeRequestWebhook
}: TSecretChangeRequestSecretImportsFnsFactoryDep) => {
  const queueClosedWebhook = async (approvalRequest: TApprovalRequests, secretChangeRequest: TSecretChangeRequests) => {
    try {
      const project = await projectDAL.findById(approvalRequest.projectId);
      const policy = approvalRequest.policyId
        ? await secretChangePolicyService.findSecretChangePolicyById(approvalRequest.policyId)
        : undefined;
      const [folder] = await folderDAL.findSecretPathByFolderIds(approvalRequest.projectId, [
        secretChangeRequest.folderId
      ]);
      if (!project || !policy || !folder) {
        logger.warn(
          `Skipping change request webhook, project, policy or folder not found [requestId=${approvalRequest.id}] [action=${ChangeRequestWebhookAction.Closed}]`
        );
        return;
      }
      await queueChangeRequestWebhook({
        action: ChangeRequestWebhookAction.Closed,
        approvalRequest,
        secretChangeRequest,
        policy,
        project,
        environment: folder.environmentSlug,
        environmentName: folder.environmentName,
        secretPath: folder.path
      });
    } catch (error) {
      logger.error(
        error,
        `Failed to queue change request webhook [requestId=${approvalRequest.id}] [action=${ChangeRequestWebhookAction.Closed}]`
      );
    }
  };

  const findImportSource = async (secretImport: { importEnv: string; importPath: string }, tx?: Knex) => {
    const sourceEnv = await projectEnvDAL.findByIdIncludingExpired(secretImport.importEnv, tx);
    return sourceEnv
      ? { importFromEnvironment: sourceEnv.slug, importFromSecretPath: secretImport.importPath }
      : undefined;
  };

  const closeOpenRequests = async (openRequests: TOpenImportPinRequest[], closedByUserId: string | null, tx: Knex) => {
    const closed: { approvalRequest: TApprovalRequests; secretChangeRequest: TSecretChangeRequests }[] = [];
    for (const { secretChangeId, approvalRequestId } of openRequests) {
      // eslint-disable-next-line no-await-in-loop
      const approvalRequest = await approvalRequestDAL.updateById(
        approvalRequestId,
        { status: ApprovalRequestStatus.Closed },
        tx
      );
      // eslint-disable-next-line no-await-in-loop
      const secretChangeRequest = await secretChangeRequestDAL.updateById(
        secretChangeId,
        { statusChangedByUserId: closedByUserId },
        tx
      );
      closed.push({ approvalRequest, secretChangeRequest });
    }
    if (!closed.length) return;
    await runAfterCommit(tx, async () => {
      for (const { approvalRequest, secretChangeRequest } of closed) {
        // eslint-disable-next-line no-await-in-loop
        await queueClosedWebhook(approvalRequest, secretChangeRequest);
      }
    });
  };

  const announceImportPinChangeRequest = async ({
    approvalRequest,
    secretChangeRequest,
    policy,
    project,
    projectId,
    environment,
    secretPath,
    secretImportId,
    actor,
    actorId,
    actorOrgId
  }: TAnnounceImportPinChangeRequest) => {
    try {
      const lines = await secretChangeRequestDAL.findImportVersionsBySecretChangeIds(
        [secretChangeRequest.id],
        secretChangeRequestDAL.primaryNode()
      );
      const secretKeys = toSecretKeys(lines);

      await runSecretChangeRequestSideEffects({
        approvalRequest,
        secretChangeRequest,
        policy,
        project,
        commits: lines,
        environment,
        secretPath,
        secretKeys,
        actor,
        actorId,
        actorOrgId
      });

      const secretImport = await secretImportDAL.findOne({ id: secretImportId });
      const importSource = secretImport ? await findImportSource(secretImport) : undefined;

      const auditActor = buildRequestedByActor({
        committerUserId: approvalRequest.requesterId,
        committerUser: { email: approvalRequest.requesterEmail, username: approvalRequest.requesterEmail },
        committerIdentity: approvalRequest.machineIdentityId
          ? { identityId: approvalRequest.machineIdentityId, name: approvalRequest.requesterName }
          : null
      });
      if (auditActor) {
        await auditLogService.createAuditLog({
          projectId,
          orgId: actorOrgId,
          actor: auditActor,
          event: {
            type: EventType.SECRET_APPROVAL_REQUEST,
            metadata: {
              committedBy: approvalRequest.requesterId,
              committedByEmail: approvalRequest.requesterId ? approvalRequest.requesterEmail : undefined,
              secretApprovalRequestId: approvalRequest.id,
              secretApprovalRequestSlug: secretChangeRequest.slug,
              eventType: SecretApprovalEvent.ImportUpdate,
              secretImportId,
              ...importSource,
              secrets: secretKeys.map((secretKey) => ({ secretKey })),
              environment,
              secretPath
            }
          }
        });
      }
    } catch (error) {
      logger.error(
        error,
        `Failed to announce the change request of a secret import [requestId=${approvalRequest.id}] [secretImportId=${secretImportId}]`
      );
    }
  };

  const syncImportPinChangeRequest: TSecretChangeRequestMethods["syncImportPinChangeRequest"] = async (
    { policyId, projectId, folderId, environment, secretPath, secretImportId, actor, actorId, actorOrgId, lines },
    tx
  ) => {
    const lockedPolicy = await approvalPolicyDAL.findByIdForShare(policyId, tx);
    const policy = lockedPolicy ? await secretChangePolicyService.findSecretChangePolicyById(policyId, tx) : null;
    if (!policy) {
      return {
        outcome: ImportPinChangeRequestOutcome.Refused,
        reason:
          "The secret change policy that covers this folder was removed while its change request was being opened. The import is updated on the next change to its source."
      };
    }

    const openRequests = await secretChangeRequestDAL.findOpenBySecretImportId(secretImportId, tx);
    const closedByUserId = actor === ActorType.USER ? actorId : null;
    if (!lines.length) {
      if (!openRequests.length) return { outcome: ImportPinChangeRequestOutcome.Unchanged };
      await closeOpenRequests(openRequests, closedByUserId, tx);
      return { outcome: ImportPinChangeRequestOutcome.Closed };
    }

    if (openRequests.length === 1) {
      const openLines = await secretChangeRequestDAL.findImportVersionSummariesBySecretChangeIds(
        [openRequests[0].secretChangeId],
        tx
      );
      const openLineKeys = new Set(openLines.map((line) => toLineKey({ ...line, op: line.op as ImportPinLineOp })));
      if (openLineKeys.size === lines.length && lines.every((line) => openLineKeys.has(toLineKey(line)))) {
        return {
          outcome: ImportPinChangeRequestOutcome.Unchanged,
          approvalRequestId: openRequests[0].approvalRequestId
        };
      }
    }

    const policySteps = await approvalPolicyDAL.findStepsByPolicyId(policy.id, tx);
    if (!policySteps.length) {
      return {
        outcome: ImportPinChangeRequestOutcome.Refused,
        reason: `The source has newer secret versions, but secret change policy '${policy.name}' has no approvers to review them. Edit the policy and set its approvers.`
      };
    }

    await closeOpenRequests(openRequests, closedByUserId, tx);
    const project = await projectDAL.findById(projectId, tx);
    if (!project) throw new NotFoundError({ message: `Project with ID '${projectId}' not found` });
    const created = await writeSecretChangeRequest(
      {
        policyId: policy.id,
        folderId,
        projectId,
        orgId: project.orgId,
        actor,
        actorId,
        commits: [],
        commitTags: {},
        secretImportId,
        importVersions: lines
      },
      tx
    );

    const announce = () =>
      announceImportPinChangeRequest({
        ...created,
        project,
        projectId,
        environment,
        secretPath,
        secretImportId,
        actor,
        actorId,
        actorOrgId
      });
    await runAfterCommit(tx, announce);

    return { outcome: ImportPinChangeRequestOutcome.Opened, approvalRequestId: created.approvalRequest.id };
  };

  const closeImportPinChangeRequests: TSecretChangeRequestMethods["closeImportPinChangeRequests"] = async (
    { secretImportId, closedByUserId },
    tx
  ) => {
    const openRequests = await secretChangeRequestDAL.findOpenBySecretImportId(secretImportId, tx);
    await closeOpenRequests(openRequests, closedByUserId ?? null, tx);
  };

  const applyImportPinRequestLines = async (
    { secretImportId, secretChangeId, folderId }: { secretImportId: string; secretChangeId: string; folderId: string },
    tx: Knex
  ): Promise<{
    conflicts: TSecretApprovalCommitConflict[];
    secretKeys: string[];
    importSource?: { importFromEnvironment: string; importFromSecretPath: string };
  }> => {
    const secretImport = await secretImportDAL.findOne({ id: secretImportId, folderId }, tx);
    if (!secretImport?.isPinned) {
      throw new BadRequestError({
        message:
          "This change request updates a secret import that no longer exists in this folder. Close the request instead."
      });
    }
    const lines = await secretChangeRequestDAL.findImportVersionsBySecretChangeIds([secretChangeId], tx);
    const applicableLines = lines.flatMap((line) =>
      line.secretId
        ? [
            {
              id: line.id,
              op: line.op as ImportPinLineOp,
              secretId: line.secretId,
              fromSecretVersionId: line.fromSecretVersionId,
              toSecretVersionId: line.toSecretVersionId,
              toVersion: line.toVersion?.version ?? null
            }
          ]
        : []
    );
    const { unappliedLines } = await applyImportPinLines(
      { secretImportVersionDAL, secretImportId, lines: applicableLines },
      tx
    );
    await secretImportDAL.updateById(
      secretImportId,
      { lastReplicated: new Date(), replicationStatus: null, isReplicationSuccess: true },
      tx
    );
    return {
      conflicts: unappliedLines.map(({ id, op }) => ({ secretId: id, op: toCommitOperation(op) })),
      secretKeys: toSecretKeys(lines),
      importSource: await findImportSource(secretImport, tx)
    };
  };

  const syncMergedImportPins = async ({
    projectId,
    actorOrgId,
    actor,
    actorId,
    folder
  }: {
    projectId: string;
    actorOrgId: string;
    actor: ActorType;
    actorId: string;
    folder: { path: string; environmentSlug: string; environmentName: string };
  }) => {
    await secretQueueService.syncSecrets({
      projectId,
      orgId: actorOrgId,
      secretPath: folder.path,
      environmentSlug: folder.environmentSlug,
      environmentName: folder.environmentName,
      actorId,
      actor,
      events: [
        {
          type: ProjectEvents.SecretImportMutation,
          projectId,
          secretPath: folder.path,
          environment: folder.environmentSlug
        }
      ]
    });
  };

  const markImportPinRequestClosed = async ({ secretImportId }: { secretImportId: string }, tx: Knex) => {
    const openRequests = await secretChangeRequestDAL.findOpenBySecretImportId(secretImportId, tx);
    if (openRequests.length) return;
    await secretImportDAL.update(
      { id: secretImportId, replicationStatus: PINS_AWAITING_APPROVAL_STATUS },
      { lastReplicated: new Date(), replicationStatus: PINS_CHANGE_REQUEST_CLOSED_STATUS, isReplicationSuccess: false },
      tx
    );
  };

  const formatImportPinCommits = async ({
    secretChangeId,
    projectId,
    decryptor,
    permission,
    isReviewer,
    isRequestOpen
  }: {
    secretChangeId: string;
    projectId: string;
    decryptor: Parameters<typeof formatImportPinLinesAsCommits>[0]["decryptor"];
    permission: Parameters<typeof buildSecretApprovalCommitValueAccess>[0]["permission"];
    isReviewer: boolean;
    isRequestOpen: boolean;
  }) => {
    const lines = await secretChangeRequestDAL.findImportVersionsBySecretChangeIds([secretChangeId]);
    if (!lines.length) return [];

    const versionFolderIds = unique(
      lines.flatMap(({ toVersion, fromVersion }) =>
        [toVersion, fromVersion].flatMap((version) => (version ? [version.folderId] : []))
      )
    );
    const [versionFolders, { tagsBySecretId, lastRecordedTagsBySecretId }] = await Promise.all([
      folderDAL.findSecretPathByFolderIds(projectId, versionFolderIds),
      secretImportVersionDAL.findTagsBySecretIds(lines.flatMap(({ secretId }) => (secretId ? [secretId] : [])))
    ]);
    const valueAccessByFolderId = new Map(
      versionFolders.flatMap((folder) =>
        folder
          ? [
              [
                folder.id,
                buildSecretApprovalCommitValueAccess({
                  permission,
                  isReviewer,
                  isRequestOpen,
                  environment: folder.environmentSlug,
                  secretPath: folder.path
                })
              ] as const
            ]
          : []
      )
    );

    return formatImportPinLinesAsCommits({
      lines,
      tagsBySecretId: Object.fromEntries(tagsBySecretId),
      lastRecordedTagsBySecretId: Object.fromEntries(lastRecordedTagsBySecretId),
      decryptor,
      canReadSecretValue: (folderId, tags) =>
        valueAccessByFolderId.get(folderId)?.(tags) ?? (isReviewer && isRequestOpen)
    });
  };

  const findImportPinCommitsBySecretChangeIds = async (secretChangeIds: string[]) => {
    const lines = await secretChangeRequestDAL.findImportVersionSummariesBySecretChangeIds(secretChangeIds);
    return lines.map(({ op, secretId, secretChangeId }) => ({ op: toCommitOperation(op), secretId, secretChangeId }));
  };

  return {
    syncImportPinChangeRequest,
    closeImportPinChangeRequests,
    applyImportPinRequestLines,
    syncMergedImportPins,
    markImportPinRequestClosed,
    formatImportPinCommits,
    findImportPinCommitsBySecretChangeIds
  };
};
