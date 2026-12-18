/* eslint-disable no-await-in-loop */
import { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import {
  AlertChannelType,
  AlertPrincipalType,
  TAlertLifecycleService,
  TChannelRecipientInput
} from "@app/domains/platform/alerting/ce/module";
import { ProjectPermissionSecretActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { SecretReadAccess, TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { BadRequestError, ConflictError, NotFoundError } from "@app/lib/errors";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { isUuidV4 } from "@app/lib/validator";

import { TSecretFolderDALFactory } from "../secret-folder/secret-folder-dal";
import { TSecretV2BridgeDALFactory } from "../secret-v2-bridge/secret-v2-bridge-dal";
import { TReminderDALFactory } from "./reminder-dal";
import { emitSecretReminderDue, SECRET_REMINDER_DUE_EVENT, SECRET_REMINDER_RESOURCE_TYPE } from "./reminder-events";
import { advanceReminderDate, getReminderDueWindow, toUtcDateString } from "./reminder-fns";
import { TCreateReminderDTO, TReminderMove, TReminderServiceFactory } from "./reminder-types";

const ORPHAN_REAP_BATCH_SIZE = 500;
const MAX_ORPHAN_REAP_BATCHES = 20;

const REMINDER_ALERT_NAME = "Secret reminder";

type TReminderServiceFactoryDep = {
  reminderDAL: TReminderDALFactory;
  eventEmitter: TEventEmitter;
  alertLifecycleService: Pick<
    TAlertLifecycleService,
    | "prepareAlertForResource"
    | "within"
    | "listRecipientsForResources"
    | "deleteAlertsForDeletedResources"
    | "listResourceIds"
    | "filterRecipientsInScope"
  >;
  secretsPermissionService: TSecretsPermissionService;
  secretV2BridgeDAL: Pick<
    TSecretV2BridgeDALFactory,
    "invalidateSecretCacheByProjectId" | "findOneWithTags" | "find" | "findExistingIds"
  >;
  folderDAL: Pick<TSecretFolderDALFactory, "findSecretPathByFolderIds">;
};

export const reminderServiceFactory = ({
  reminderDAL,
  eventEmitter,
  alertLifecycleService,
  secretsPermissionService,
  secretV2BridgeDAL,
  folderDAL
}: TReminderServiceFactoryDep): TReminderServiceFactory => {
  const $addDays = (days: number, fromDate: Date = new Date()): Date => {
    const result = new Date(fromDate);
    result.setDate(result.getDate() + days);
    return result;
  };

  const $lifecycle = (tx?: Knex) =>
    tx ? alertLifecycleService.within(sealKnexTransaction(tx)) : alertLifecycleService;

  const $findReminderRecipientIds = async (secretIds: string[], tx?: Knex): Promise<Map<string, string[]>> => {
    const rows = await $lifecycle(tx).listRecipientsForResources({
      resourceType: SECRET_REMINDER_RESOURCE_TYPE,
      resourceIds: secretIds,
      channelType: AlertChannelType.Email,
      principalType: AlertPrincipalType.User
    });
    const bySecret = new Map<string, string[]>();
    rows.forEach(({ resourceId, principalId }) => {
      bySecret.set(resourceId, [...(bySecret.get(resourceId) ?? []), principalId]);
    });
    return bySecret;
  };

  // Who a reminder's email goes to. An empty list keeps the reminder's original meaning: everyone in the
  // project.
  const $resolveEmailRecipients = async ({
    orgId,
    projectId,
    recipients
  }: {
    orgId: string;
    projectId: string;
    recipients?: string[] | null;
  }): Promise<TChannelRecipientInput[]> => {
    // Reminder recipients were never pruned when someone left the project, so drop them rather than fail.
    const requested = [...new Set(recipients ?? [])];
    const inScope = await alertLifecycleService.filterRecipientsInScope(
      { orgId, projectId },
      requested.map((principalId) => ({ principalType: AlertPrincipalType.User, principalId }))
    );
    // Falling back to the whole project here would send the secret's key, path and note to people nobody
    // chose, so a list with nobody left in it is refused instead.
    if (requested.length && !inScope.length) {
      throw new BadRequestError({
        message: "None of the selected reminder recipients are members of this project. Choose recipients again."
      });
    }
    return inScope.length ? inScope : [{ principalType: AlertPrincipalType.ProjectMembers, principalId: projectId }];
  };

  const $getSecretForPermissionCheck = async (secretId: string) => {
    const secret = await secretV2BridgeDAL.findOneWithTags({ [`${TableName.SecretV2}.id` as "id"]: secretId });
    if (!secret) {
      throw new BadRequestError({ message: `Secret ${secretId} not found` });
    }

    const [folderWithPath] = await folderDAL.findSecretPathByFolderIds(secret.projectId, [secret.folderId]);
    if (!folderWithPath) {
      throw new NotFoundError({
        message: `Folder with id '${secret.folderId}' not found`
      });
    }

    return {
      secret,
      subjectFields: {
        environment: folderWithPath.environmentSlug,
        secretPath: folderWithPath.path,
        secretName: secret.key,
        secretTags: secret.tags.map((tag) => tag.slug)
      }
    };
  };

  const $schedule = ({
    repeatDays,
    nextReminderDate: nextReminderDateInput,
    fromDate: fromDateInput
  }: {
    repeatDays?: number | null;
    nextReminderDate?: string | null;
    fromDate?: string | null;
  }) => {
    let nextReminderDate;
    let fromDate;
    if (nextReminderDateInput) {
      nextReminderDate = new Date(nextReminderDateInput);
    }

    if (repeatDays) {
      if (fromDateInput) {
        fromDate = new Date(fromDateInput);
        nextReminderDate = fromDate;
      } else {
        nextReminderDate = $addDays(repeatDays);
      }
    }

    if (!nextReminderDate) {
      throw new BadRequestError({ message: "repeatDays must be a positive number" });
    }
    return { nextReminderDate, fromDate };
  };

  // Everything that can refuse a reminder runs here, before anything is written: the caller's permission on
  // the secret, the schedule, the recipients, and the alert module's own checks on the reminder's alert. A
  // caller that writes something else in the same request (a secret update) prepares first, so a refused
  // reminder fails the request before that write.
  const prepareReminder: TReminderServiceFactory["prepareReminder"] = async ({ actor, reminder }) => {
    const { secret, subjectFields } = await $getSecretForPermissionCheck(reminder.secretId!);
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId: secret.projectId });
    permission.assert({
      action: ProjectPermissionSecretActions.Edit,
      subject: ProjectPermissionSub.Secrets,
      fields: subjectFields
    });

    const { nextReminderDate, fromDate } = $schedule(reminder);

    // Given `channels`, they are the alert's complete channel list. Otherwise the reminder API only knows
    // user ids, so it sets the alert's email recipients and leaves every other channel as the user set it.
    const alert = await alertLifecycleService.prepareAlertForResource({
      resourceType: SECRET_REMINDER_RESOURCE_TYPE,
      resourceId: secret.id,
      projectId: secret.projectId,
      eventType: SECRET_REMINDER_DUE_EVENT,
      name: REMINDER_ALERT_NAME,
      channels: reminder.channels
        ? { replaceAll: reminder.channels }
        : {
            replaceRecipients: {
              channelType: AlertChannelType.Email,
              recipients: await $resolveEmailRecipients({
                orgId: actor.org.id,
                projectId: secret.projectId,
                recipients: reminder.recipients
              })
            }
          },
      actor
    });

    return {
      secretId: secret.id,
      secretName: secret.key,
      projectId: secret.projectId,
      schedule: { message: reminder.message, repeatDays: reminder.repeatDays, nextReminderDate, fromDate },
      alert
    };
  };

  // Writes a prepared reminder and its alert in the caller's transaction, so the two land together.
  const applyReminder: TReminderServiceFactory["applyReminder"] = async (prepared, tx) => {
    await alertLifecycleService.within(sealKnexTransaction(tx)).applyPreparedAlert(prepared.alert);

    const existingReminder = await reminderDAL.findOne({ secretId: prepared.secretId }, tx);
    if (existingReminder) {
      await reminderDAL.updateById(existingReminder.id, prepared.schedule, tx);
      return { id: existingReminder.id, created: false };
    }
    const newReminder = await reminderDAL.create({ secretId: prepared.secretId, ...prepared.schedule }, tx);
    return { id: newReminder.id, created: true };
  };

  const createReminder: TReminderServiceFactory["createReminder"] = async (dto: TCreateReminderDTO) => {
    const prepared = await prepareReminder(dto);
    const result = await reminderDAL.transaction((tx) => applyReminder(prepared, tx));
    await secretV2BridgeDAL.invalidateSecretCacheByProjectId(prepared.projectId);
    return result;
  };

  const $reminderExists = (secretId: string) =>
    new ConflictError({
      message: `Secret with ID '${secretId}' already has a reminder. Update it instead of creating one.`
    });

  const createReminderIfAbsent: TReminderServiceFactory["createReminderIfAbsent"] = async (dto) => {
    const prepared = await prepareReminder(dto).catch(async (error: unknown) => {
      // A concurrent create can commit between the alert checks in prepareReminder, which then refuse this
      // request as a duplicate alert, meaning the other request won. Read on the primary, which a replica may
      // not have caught up with.
      if (
        error instanceof RuleViolationError &&
        (await reminderDAL.transaction((tx) => reminderDAL.findOne({ secretId: dto.reminder.secretId }, tx)))
      ) {
        throw $reminderExists(dto.reminder.secretId);
      }
      throw error;
    });
    const reminder = await reminderDAL.transaction(async (tx) => {
      const created = await reminderDAL.createIfAbsent({ secretId: prepared.secretId, ...prepared.schedule }, tx);
      if (!created) throw $reminderExists(prepared.secretId);
      await alertLifecycleService.within(sealKnexTransaction(tx)).applyPreparedAlert(prepared.alert);
      return created;
    });
    await secretV2BridgeDAL.invalidateSecretCacheByProjectId(prepared.projectId);
    return { reminder, secretName: prepared.secretName };
  };

  const getReminder: TReminderServiceFactory["getReminder"] = async ({ secretId, actor }) => {
    const { secret, subjectFields } = await $getSecretForPermissionCheck(secretId);
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId: secret.projectId });
    SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret, subjectFields);
    const reminder = await reminderDAL.findSecretReminder(secretId);
    if (!reminder) return null;
    const recipientIds = await $findReminderRecipientIds([secretId]);
    return { ...reminder, recipients: recipientIds.get(secretId) ?? [] };
  };

  const dispatchDueReminders: TReminderServiceFactory["dispatchDueReminders"] = async ({ now = new Date() } = {}) => {
    const dueReminders = await reminderDAL.findDueReminders(getReminderDueWindow(now));

    for (const reminder of dueReminders) {
      const { secretId } = reminder;
      // eslint-disable-next-line no-continue
      if (!secretId) continue;
      try {
        // Delivery happens in the alert module after commit, so nothing slow runs in this transaction.
        await reminderDAL.transaction(async (tx) => {
          // The due list was read before this transaction, so a reminder cancelled or rescheduled since
          // must not fire on its old date or have its new one overwritten.
          const current = await reminderDAL.findByIdForUpdate(reminder.id, tx);
          if (!current || current.nextReminderDate.getTime() !== reminder.nextReminderDate.getTime()) return;

          await emitSecretReminderDue(
            eventEmitter,
            {
              orgId: reminder.orgId,
              projectId: reminder.projectId,
              secretId,
              note: current.message,
              repeatDays: current.repeatDays,
              occurrenceDate: toUtcDateString(current.nextReminderDate)
            },
            tx
          );
          if (current.repeatDays) {
            await reminderDAL.updateById(
              reminder.id,
              { nextReminderDate: advanceReminderDate(current.nextReminderDate, current.repeatDays, now) },
              tx
            );
          } else {
            await reminderDAL.deleteById(reminder.id, tx);
          }
        });
      } catch (error) {
        logger.error(error, `Failed to dispatch secret reminder [reminderId=${reminder.id}] [secretId=${secretId}]`);
      }
    }
  };

  // Deleting a reminder or its secret reaps the alert inline. This covers secrets removed by cascade
  // (folder, environment or project deletion), which no reminder code sees and which nothing cascades
  // to because alerts.resourceId has no foreign key.
  const reapOrphanedReminderAlerts: TReminderServiceFactory["reapOrphanedReminderAlerts"] = async () => {
    let afterResourceId: string | undefined;
    let reapedBatches = 0;
    while (reapedBatches < MAX_ORPHAN_REAP_BATCHES) {
      const resourceIds = await alertLifecycleService.listResourceIds({
        resourceType: SECRET_REMINDER_RESOURCE_TYPE,
        afterResourceId,
        limit: ORPHAN_REAP_BATCH_SIZE
      });
      if (resourceIds.length === 0) return;

      const existingSecretIds = new Set(await secretV2BridgeDAL.findExistingIds(resourceIds.filter(isUuidV4)));
      const orphanedSecretIds = resourceIds.filter((resourceId) => !existingSecretIds.has(resourceId.toLowerCase()));
      if (orphanedSecretIds.length) {
        await alertLifecycleService.deleteAlertsForDeletedResources({
          resourceType: SECRET_REMINDER_RESOURCE_TYPE,
          resourceIds: orphanedSecretIds
        });
        reapedBatches += 1;
      }
      if (resourceIds.length < ORPHAN_REAP_BATCH_SIZE) return;
      afterResourceId = resourceIds[resourceIds.length - 1];
    }
    logger.warn(`Stopped reaping orphaned secret reminder alerts after ${MAX_ORPHAN_REAP_BATCHES} batches`);
  };

  const deleteReminderBySecretId: TReminderServiceFactory["deleteReminderBySecretId"] = async (
    secretId: string,
    projectId: string,
    tx?: Knex
  ) => {
    await reminderDAL.delete({ secretId }, tx);
    await $lifecycle(tx).deleteAlertsForDeletedResources({
      resourceType: SECRET_REMINDER_RESOURCE_TYPE,
      resourceIds: [secretId]
    });
    await secretV2BridgeDAL.invalidateSecretCacheByProjectId(projectId, tx);
  };

  const deleteReminder: TReminderServiceFactory["deleteReminder"] = async ({ actor, secretId }) => {
    const { secret, subjectFields } = await $getSecretForPermissionCheck(secretId);
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId: secret.projectId });

    permission.assert({
      action: ProjectPermissionSecretActions.Edit,
      subject: ProjectPermissionSub.Secrets,
      fields: subjectFields
    });
    await deleteReminderBySecretId(secretId, secret.projectId);
  };

  // A moved secret takes its reminder with it, schedule and alert, replacing any reminder the destination
  // secret already had. Returns the moves whose source had a reminder.
  const $carrySchedules = async (moves: TReminderMove[], tx: Knex): Promise<TReminderMove[]> => {
    const sourceReminders = await reminderDAL.findSecretReminders(
      moves.map((move) => move.fromSecretId),
      tx
    );
    const reminderBySecretId = new Map(sourceReminders.map((reminder) => [reminder.secretId, reminder]));
    const carried = moves.filter((move) => reminderBySecretId.has(move.fromSecretId));
    if (carried.length === 0) return [];

    const destinationIds = carried.map((move) => move.toSecretId);
    await reminderDAL.delete({ $in: { secretId: destinationIds } }, tx);
    await alertLifecycleService.within(sealKnexTransaction(tx)).deleteAlertsForDeletedResources({
      resourceType: SECRET_REMINDER_RESOURCE_TYPE,
      resourceIds: destinationIds
    });
    await reminderDAL.insertMany(
      carried.map((move) => {
        const { message, repeatDays, nextReminderDate, fromDate } = reminderBySecretId.get(move.fromSecretId)!;
        return { secretId: move.toSecretId, message, repeatDays, nextReminderDate, fromDate };
      }),
      tx
    );
    return carried;
  };

  // For a secret deleted at its source. Its alert follows it to the new id rather than being rebuilt, so
  // channel secrets (webhook signing keys, PagerDuty integration keys) and send history go with it.
  const moveReminders: TReminderServiceFactory["moveReminders"] = async (moves, tx) => {
    const carried = await $carrySchedules(moves, tx);
    for (const move of carried) {
      await alertLifecycleService.within(sealKnexTransaction(tx)).moveAlertsToResource({
        resourceType: SECRET_REMINDER_RESOURCE_TYPE,
        fromResourceId: move.fromSecretId,
        toResourceId: move.toSecretId
      });
    }
  };

  // For a secret that also stays at its source, whose reminder keeps firing there. The source keeps its
  // alert and the destination gets a copy.
  const copyReminders: TReminderServiceFactory["copyReminders"] = async (moves, tx) => {
    const carried = await $carrySchedules(moves, tx);
    if (carried.length === 0) return;
    // Qualified: this find joins tags, metadata, folders and environments, which all have an id column.
    const secrets = await secretV2BridgeDAL.find(
      { $in: { [`${TableName.SecretV2}.id` as "id"]: carried.map((move) => move.fromSecretId) } },
      { tx }
    );
    const projectIdBySecretId = new Map(secrets.map((secret) => [secret.id, secret.projectId]));
    for (const move of carried) {
      await alertLifecycleService.within(sealKnexTransaction(tx)).copyAlertsToResource({
        resourceType: SECRET_REMINDER_RESOURCE_TYPE,
        projectId: projectIdBySecretId.get(move.fromSecretId)!,
        fromResourceId: move.fromSecretId,
        toResourceId: move.toSecretId
      });
    }
  };

  const getRemindersForDashboard: TReminderServiceFactory["getRemindersForDashboard"] = async (secretIds) => {
    // scott we don't need to check permissions/secret existence because these are the
    // secrets from the dashboard that have already gone through these checks

    const reminders = await reminderDAL.findSecretReminders(secretIds);
    const recipientIds = await $findReminderRecipientIds(
      reminders.map((reminder) => reminder.secretId).filter((id): id is string => Boolean(id))
    );

    const reminderMap: Record<string, (typeof reminders)[number] & { recipients: string[] }> = {};

    reminders.forEach((reminder) => {
      if (reminder.secretId) {
        reminderMap[reminder.secretId] = { ...reminder, recipients: recipientIds.get(reminder.secretId) ?? [] };
      }
    });

    return reminderMap;
  };

  return {
    prepareReminder,
    applyReminder,
    createReminder,
    createReminderIfAbsent,
    getReminder,
    dispatchDueReminders,
    reapOrphanedReminderAlerts,
    deleteReminder,
    deleteReminderBySecretId,
    moveReminders,
    copyReminders,
    getRemindersForDashboard
  };
};
