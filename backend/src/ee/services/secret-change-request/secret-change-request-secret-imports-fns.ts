import { Knex } from "knex";

import { TApprovalRequests, TSecretChangeRequests } from "@app/db/schemas";
import { EventType, SecretApprovalEvent } from "@app/ee/services/audit-log/audit-log-types";
import { ProjectEvents } from "@app/ee/services/project-events/project-events-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { groupBy, unique } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { ApprovalRequestStatus } from "@app/services/approval-policy/approval-policy-enums";
import { applyImportPinLines, toCommitOperation } from "@app/services/secret-import-version/secret-import-version-fns";
import { ImportPinLineOp } from "@app/services/secret-import-version/secret-import-version-types";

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
  writeSecretChangeRequest: (
    input: TWriteSecretChangeRequestInput,
    tx: Knex
  ) => Promise<{ approvalRequest: TApprovalRequests }>;
  findSecretChangeRequestOrThrow: (
    requestId: string,
    tx?: Knex
  ) => Promise<{ approvalRequest: TApprovalRequests; secretChangeRequest: TSecretChangeRequests }>;
  runSecretChangeRequestSideEffects: TSecretChangeRequestFnsFactory["runSecretChangeRequestSideEffects"];
};

type TOpenImportPinRequest = { secretChangeId: string; approvalRequestId: string };

type TAnnounceImportPinChangeRequest = {
  approvalRequestId: string;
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

const toSecretKeys = (lines: { toVersion?: { key: string }; fromVersion?: { key: string } }[]) =>
  unique(
    lines.flatMap(({ toVersion, fromVersion }) => {
      const secretKey = toVersion?.key ?? fromVersion?.key;
      return secretKey ? [secretKey] : [];
    })
  );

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
  writeSecretChangeRequest,
  findSecretChangeRequestOrThrow,
  runSecretChangeRequestSideEffects
}: TSecretChangeRequestSecretImportsFnsFactoryDep) => {
  const closeOpenRequests = async (openRequests: TOpenImportPinRequest[], closedByUserId: string | null, tx: Knex) => {
    for (const { secretChangeId, approvalRequestId } of openRequests) {
      // eslint-disable-next-line no-await-in-loop
      await approvalRequestDAL.updateById(approvalRequestId, { status: ApprovalRequestStatus.Closed }, tx);
      // eslint-disable-next-line no-await-in-loop
      await secretChangeRequestDAL.updateById(secretChangeId, { statusChangedByUserId: closedByUserId }, tx);
    }
  };

  const announceImportPinChangeRequest = async ({
    approvalRequestId,
    projectId,
    environment,
    secretPath,
    secretImportId,
    actor,
    actorId,
    actorOrgId
  }: TAnnounceImportPinChangeRequest) => {
    try {
      const primary = secretChangeRequestDAL.primaryNode();
      const { approvalRequest, secretChangeRequest } = await findSecretChangeRequestOrThrow(approvalRequestId, primary);
      const policy = await secretChangePolicyService.findSecretChangePolicyById(
        approvalRequest.policyId as string,
        primary
      );
      const project = await projectDAL.findById(projectId, primary);
      if (!policy || !project) return;

      const lines = await secretChangeRequestDAL.findImportVersionsBySecretChangeIds([secretChangeRequest.id], primary);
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
              secretApprovalRequestId: approvalRequest.id,
              secretApprovalRequestSlug: secretChangeRequest.slug,
              eventType: SecretApprovalEvent.ImportUpdate,
              secretImportId,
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
        `Failed to announce the change request of a secret import [requestId=${approvalRequestId}] [secretImportId=${secretImportId}]`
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
      const openLines = await secretChangeRequestDAL.findImportVersionsBySecretChangeIds(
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
    const { approvalRequest } = await writeSecretChangeRequest(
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
        approvalRequestId: approvalRequest.id,
        projectId,
        environment,
        secretPath,
        secretImportId,
        actor,
        actorId,
        actorOrgId
      });
    const commit = (tx as unknown as Partial<Knex.Transaction>).executionPromise;
    if (commit) {
      void commit.then(announce, () => undefined);
    } else {
      await announce();
    }

    return { outcome: ImportPinChangeRequestOutcome.Opened, approvalRequestId: approvalRequest.id };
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
  ): Promise<{ conflicts: TSecretApprovalCommitConflict[]; secretKeys: string[] }> => {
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
    return {
      conflicts: unappliedLines.map(({ id, op }) => ({ secretId: id, op: toCommitOperation(op) })),
      secretKeys: toSecretKeys(lines)
    };
  };

  const syncMergedImportPins = async ({
    secretImportId,
    approvalRequestId,
    projectId,
    actorOrgId,
    actor,
    actorId,
    folder
  }: {
    secretImportId: string;
    approvalRequestId: string;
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

    try {
      await secretImportDAL.updateById(secretImportId, {
        lastReplicated: new Date(),
        replicationStatus: null,
        isReplicationSuccess: true
      });
    } catch (error) {
      logger.error(
        error,
        `Failed to clear the status of a secret import after its change request merged [requestId=${approvalRequestId}] [secretImportId=${secretImportId}]`
      );
    }
  };

  const assertImportPinRequestCanReopen = async (
    { secretImportId, folderId }: { secretImportId: string; folderId: string },
    tx: Knex
  ) => {
    const secretImport = await secretImportDAL.findOne({ id: secretImportId, folderId }, tx);
    const openRequests = await secretChangeRequestDAL.findOpenBySecretImportId(secretImportId, tx);
    if (secretImport?.isPinned && !openRequests.length) return;
    throw new BadRequestError({
      message: secretImport?.isPinned
        ? "This change request cannot be reopened because a newer change request is already open for the same secret import. Review that one instead."
        : "This change request cannot be reopened because its secret import no longer exists.",
      name: "ReopenImportChangeRequest"
    });
  };

  const formatImportPinCommits = async ({
    secretImportId,
    secretChangeId,
    projectId,
    decryptor,
    permission,
    isReviewer,
    isRequestOpen
  }: {
    secretImportId: string;
    secretChangeId: string;
    projectId: string;
    decryptor: Parameters<typeof formatImportPinLinesAsCommits>[0]["decryptor"];
    permission: Parameters<typeof buildSecretApprovalCommitValueAccess>[0]["permission"];
    isReviewer: boolean;
    isRequestOpen: boolean;
  }) => {
    const lines = await secretChangeRequestDAL.findImportVersionsBySecretChangeIds([secretChangeId]);
    if (!lines.length) return [];
    const secretImport = await secretImportDAL.findOne({ id: secretImportId });
    const sourceEnv = secretImport ? await projectEnvDAL.findOne({ id: secretImport.importEnv, projectId }) : undefined;
    const tags = await secretChangeRequestDAL.findSecretTagSlugsBySecretIds(
      unique(lines.flatMap(({ secretId }) => (secretId ? [secretId] : [])))
    );
    return formatImportPinLinesAsCommits({
      lines,
      tagsBySecretId: groupBy(tags, (tag) => tag.secretId),
      decryptor,
      canReadSecretValue:
        secretImport && sourceEnv
          ? buildSecretApprovalCommitValueAccess({
              permission,
              isReviewer,
              isRequestOpen,
              environment: sourceEnv.slug,
              secretPath: secretImport.importPath
            })
          : () => isReviewer && isRequestOpen
    });
  };

  const findImportPinCommitsBySecretChangeIds = async (secretChangeIds: string[]) => {
    const lines = await secretChangeRequestDAL.findImportVersionsBySecretChangeIds(secretChangeIds);
    return lines.map(({ op, secretId, secretChangeId }) => ({ op: toCommitOperation(op), secretId, secretChangeId }));
  };

  return {
    syncImportPinChangeRequest,
    closeImportPinChangeRequests,
    applyImportPinRequestLines,
    syncMergedImportPins,
    assertImportPinRequestCanReopen,
    formatImportPinCommits,
    findImportPinCommitsBySecretChangeIds
  };
};
