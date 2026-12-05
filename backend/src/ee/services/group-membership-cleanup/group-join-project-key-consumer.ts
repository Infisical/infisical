import { Knex } from "knex";
import { z } from "zod";

import { SecretKeyEncoding } from "@app/db/schemas";
import { GroupMembershipAddedEvent, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  EventResultStatus,
  parseEventPayload,
  runEventsSerially,
  TEvent,
  TEventConsumer,
  TEventConsumerResult
} from "@app/domains/platform/events/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { chunkArray, groupBy } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { recordLegacyRootKeyUsageMetric } from "@app/lib/telemetry/metrics";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TProjectBotDALFactory } from "@app/services/project-bot/project-bot-dal";
import { TProjectKeyDALFactory } from "@app/services/project-key/project-key-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { ACTORS_PER_CLEANUP_TX, withOrgAccessLocks } from "./group-exit-consumer";
import { TGroupMembershipCleanupDALFactory } from "./group-membership-cleanup-dal";

export const GROUP_JOIN_PROJECT_KEY_SHARE_CONSUMER = "group-join-project-key-share";

type TGroupJoinProjectKeyShareConsumerDep = {
  orgDAL: Pick<TOrgDALFactory, "findById" | "transaction" | "primaryNode">;
  membershipService: Pick<TMembershipService, "within">;
  groupMembershipCleanupDAL: Pick<TGroupMembershipCleanupDALFactory, "findGroupProjectsMissingKeys">;
  userDAL: Pick<TUserDALFactory, "findUserEncKeyByUserIdsBatch">;
  projectDAL: Pick<TProjectDALFactory, "findProjectGhostUser">;
  projectKeyDAL: Pick<TProjectKeyDALFactory, "findLatestProjectKey" | "insertMany">;
  projectBotDAL: Pick<TProjectBotDALFactory, "findOne">;
};

type TData = z.infer<typeof GroupMembershipAddedEvent.data>;

// Legacy E2EE (v1 and v2) projects need each member to hold the project key encrypted to their own public key. A member
// who joins a group in such a project gets it here, re-encrypted from the ghost user's key with the project bot. Reads
// from the member's side under the org-access locks, so a removal consumer deleting keys and this one converge in
// either order, and a replay writes nothing twice.
export const groupJoinProjectKeyShareConsumerFactory = ({
  orgDAL,
  membershipService,
  groupMembershipCleanupDAL,
  userDAL,
  projectDAL,
  projectKeyDAL,
  projectBotDAL
}: TGroupJoinProjectKeyShareConsumerDep): TEventConsumer<TData> => {
  // A project with no ghost user, owner key or bot is already unusable for E2EE, so retrying would never succeed. Legacy
  // refused the add for it; the add has committed by now, so the event is failed instead, which records why. Returns
  // that reason, or null once the key is shared.
  const $shareProjectKey = async (
    {
      projectId,
      groupId,
      users
    }: { projectId: string; groupId: string; users: { id: string; publicKey?: string | null }[] },
    tx: Knex
  ): Promise<string | null> => {
    // SSO-only users never get a key pair, and nothing shares the key later, so they are skipped rather than failing
    // the whole share.
    const recipients = users.filter((user) => {
      if (user.publicKey) return true;
      logger.warn(
        `Skipping legacy project key share for a user without a public key [userId=${user.id}] [projectId=${projectId}] [groupId=${groupId}]`
      );
      return false;
    });
    if (!recipients.length) return null;

    const ghostUser = await projectDAL.findProjectGhostUser(projectId, tx);
    const ghostUserLatestKey = ghostUser ? await projectKeyDAL.findLatestProjectKey(ghostUser.id, projectId, tx) : null;
    const bot = ghostUserLatestKey?.sender.publicKey ? await projectBotDAL.findOne({ projectId }, tx) : null;
    if (!ghostUser || !ghostUserLatestKey?.sender.publicKey || !bot) {
      logger.error(
        `group-join-project-key-share: project has no owner key or bot; skipping the key share [projectId=${projectId}] [groupId=${groupId}] [ghostUser=${Boolean(ghostUser)}] [ownerKey=${Boolean(ghostUserLatestKey?.sender.publicKey)}] [bot=${Boolean(bot)}]`
      );
      return `project ${projectId} has no owner key or bot`;
    }

    recordLegacyRootKeyUsageMetric({ operation: "decrypt", surface: "project_bot" });
    logger.info(`Legacy root key used to read a project bot key for group sync [projectId=${projectId}]`);
    const botPrivateKey = crypto
      .encryption()
      .symmetric()
      .decryptWithRootEncryptionKey({
        keyEncoding: bot.keyEncoding as SecretKeyEncoding,
        iv: bot.iv,
        tag: bot.tag,
        ciphertext: bot.encryptedPrivateKey
      });

    const plaintextProjectKey = crypto.encryption().asymmetric().decrypt({
      ciphertext: ghostUserLatestKey.encryptedKey,
      nonce: ghostUserLatestKey.nonce,
      publicKey: ghostUserLatestKey.sender.publicKey,
      privateKey: botPrivateKey
    });

    await projectKeyDAL.insertMany(
      recipients.map((user) => {
        const { ciphertext: encryptedKey, nonce } = crypto
          .encryption()
          .asymmetric()
          .encrypt(plaintextProjectKey, user.publicKey as string, botPrivateKey);
        return { encryptedKey, nonce, senderId: ghostUser.id, receiverId: user.id, projectId };
      }),
      tx
    );
    return null;
  };

  const $shareForUsers = async ({ orgId, groupId, userIds }: { orgId: string; groupId: string; userIds: string[] }) =>
    withOrgAccessLocks({ orgDAL, membershipService }, { orgId, actorIds: userIds }, async (tx) => {
      const missing = await groupMembershipCleanupDAL.findGroupProjectsMissingKeys({ orgId, userIds }, tx);
      if (!missing.length) return [];

      const users = await userDAL.findUserEncKeyByUserIdsBatch(
        { userIds: [...new Set(missing.map((row) => row.userId))] },
        tx
      );
      const userById = new Map(users.map((user) => [user.id, user]));
      const refusals: string[] = [];
      for (const [projectId, rows] of Object.entries(groupBy(missing, (row) => row.projectId))) {
        const projectUsers = rows.flatMap((row) => userById.get(row.userId) ?? []);
        // eslint-disable-next-line no-await-in-loop
        const refusal = await $shareProjectKey({ projectId, groupId, users: projectUsers }, tx);
        if (refusal) refusals.push(refusal);
      }
      return refusals;
    });

  const handleEvent = async (event: TEvent): Promise<TEventConsumerResult> => {
    const parsed = parseEventPayload(event, GroupMembershipAddedEvent.data, "group membership added");
    if (parsed.failure) return parsed.failure;
    const { orgId, groupId, members } = parsed.data;

    const userIds = members.filter((member) => member.actorType === ActorType.USER).map((member) => member.actorId);
    const refusals = new Set<string>();
    for (const batch of chunkArray(userIds, ACTORS_PER_CLEANUP_TX)) {
      // eslint-disable-next-line no-await-in-loop
      const batchRefusals = await $shareForUsers({ orgId, groupId, userIds: batch });
      batchRefusals?.forEach((refusal) => refusals.add(refusal));
    }
    if (refusals.size) return { id: event.id, status: EventResultStatus.Failed, error: [...refusals].join("; ") };
    return { id: event.id, status: EventResultStatus.Delivered };
  };

  return {
    name: GROUP_JOIN_PROJECT_KEY_SHARE_CONSUMER,
    dataSchema: GroupMembershipAddedEvent.data,
    subscribesTo: (eventType) => eventType === GroupMembershipAddedEvent.type,
    handle: (events) => runEventsSerially(events, handleEvent)
  };
};
