import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName, TProjectEnvironments, TProjects, TSecretFolders, TSecretsV2 } from "@app/db/schemas";
import { RemindersSchema, TReminders } from "@app/db/schemas/reminders";
import { chunkArray } from "@app/lib/fn";
import { ormify, selectAllTableCols } from "@app/lib/knex";

const SECRET_ID_CHUNK_SIZE = 10_000;

export type TReminderDALFactory = ReturnType<typeof reminderDALFactory>;

export const reminderDALFactory = (db: TDbClient) => {
  const reminderOrm = ormify(db, TableName.Reminder);

  // Due reminders whose secret is still live. Soft-deleted environments and projects keep their
  // reminders so a restore brings them back, but they do not fire in the meantime.
  const findDueReminders = async ({ from, to }: { from: Date; to: Date }, tx?: Knex) => {
    const rows = await (tx || db.replicaNode())(TableName.Reminder)
      .whereBetween(`${TableName.Reminder}.nextReminderDate`, [from, to])
      .join<TSecretsV2>(TableName.SecretV2, `${TableName.Reminder}.secretId`, `${TableName.SecretV2}.id`)
      .join<TSecretFolders>(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
      .join<TProjectEnvironments>(
        TableName.Environment,
        `${TableName.SecretFolder}.envId`,
        `${TableName.Environment}.id`
      )
      .join<TProjects>(TableName.Project, `${TableName.Environment}.projectId`, `${TableName.Project}.id`)
      .whereNull(`${TableName.Environment}.deleteAfter`)
      .whereNull(`${TableName.Project}.deleteAfter`)
      .orderBy(`${TableName.Reminder}.nextReminderDate`, "asc")
      .select(selectAllTableCols(TableName.Reminder))
      .select(db.ref("id").withSchema(TableName.Project).as("projectId"))
      .select(db.ref("orgId").withSchema(TableName.Project).as("orgId"));

    return rows.map((row) => ({
      ...RemindersSchema.parse(row),
      projectId: (row as unknown as { projectId: string }).projectId,
      orgId: (row as unknown as { orgId: string }).orgId
    }));
  };

  const findByIdForUpdate = async (id: string, tx: Knex) => {
    const reminder = await tx(TableName.Reminder).where({ id }).forUpdate().first();
    return reminder;
  };

  // Recipients are not stored here: they live on the reminder's alert email channel.
  const findSecretReminder = async (secretId: string, tx?: Knex) => {
    const reminder = await (tx || db.replicaNode())(TableName.Reminder)
      .where(`${TableName.Reminder}.secretId`, secretId)
      .select(selectAllTableCols(TableName.Reminder))
      .first();
    return reminder ? RemindersSchema.parse(reminder) : null;
  };

  const findSecretReminders = async (secretIds: string[], tx?: Knex) => {
    // One bind parameter per ID: a dashboard page of 1,000 secrets across many environments would
    // otherwise pass the 65,535 a single Postgres statement accepts. Sequential, so a large page
    // holds one connection at a time.
    const reminders: TReminders[] = [];
    for (const ids of chunkArray(secretIds, SECRET_ID_CHUNK_SIZE)) {
      // eslint-disable-next-line no-await-in-loop
      const rows = await (tx || db.replicaNode())(TableName.Reminder)
        .whereIn(`${TableName.Reminder}.secretId`, ids)
        .select(selectAllTableCols(TableName.Reminder));
      rows.forEach((row) => reminders.push(RemindersSchema.parse(row)));
    }
    return reminders;
  };

  const findByProjectAndDateRange = async (
    {
      projectId,
      startDate,
      endDate
    }: {
      projectId: string;
      startDate: Date;
      endDate: Date;
    },
    tx?: Knex
  ) => {
    const query = (tx || db.replicaNode())(TableName.Reminder)
      .whereNotNull(`${TableName.Reminder}.secretId`)
      .whereBetween(`${TableName.Reminder}.nextReminderDate`, [startDate, endDate])
      .join<TSecretsV2>(TableName.SecretV2, `${TableName.Reminder}.secretId`, `${TableName.SecretV2}.id`)
      .join<TSecretFolders>(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
      .join<TProjectEnvironments>(
        TableName.Environment,
        `${TableName.SecretFolder}.envId`,
        `${TableName.Environment}.id`
      )
      .whereNull(`${TableName.Environment}.deleteAfter`)
      .where(`${TableName.Environment}.projectId`, projectId);

    const rawReminders = await query
      .select(selectAllTableCols(TableName.Reminder))
      .select(
        db.ref("key").withSchema(TableName.SecretV2).as("secretKey"),
        db.ref("folderId").withSchema(TableName.SecretV2).as("secretFolderId"),
        db.ref("slug").withSchema(TableName.Environment).as("envSlug"),
        db.ref("name").withSchema(TableName.Environment).as("envName")
      );

    return rawReminders.map((r) => ({
      id: r.id,
      secretId: r.secretId,
      secretKey: (r as unknown as Record<string, string>).secretKey,
      nextReminderDate: r.nextReminderDate,
      message: r.message,
      repeatDays: r.repeatDays,
      folderId: (r as unknown as Record<string, string>).secretFolderId,
      envSlug: (r as unknown as Record<string, string>).envSlug,
      envName: (r as unknown as Record<string, string>).envName
    }));
  };

  return {
    ...reminderOrm,
    findDueReminders,
    findByIdForUpdate,
    findSecretReminder,
    findSecretReminders,
    findByProjectAndDateRange
  };
};
