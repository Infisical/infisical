import { Knex } from "knex";

import { TableName, TAlertChannels, TAlertChannelsInsert } from "@app/db/schemas";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols } from "@app/lib/knex";

import { AlertChannel } from "../models/alert-channel";
import { TChannelRecipientRecord } from "../models/channel-recipients";
import { AlertChannelType, AlertPrincipalType, DIRECTED_ALERT_CHANNEL_TYPES } from "../models/enums";
import { TAlertChannelStore, TRecipientInScope } from "../services/dependencies";

const A = TableName.Alert;
const M = TableName.AlertChannelMembership;
const C = TableName.AlertChannel;
const R = TableName.AlertChannelRecipient;

type TRecipientRow = { channelId: string; principalType: string; principalId: string };

const toModel = (row: TAlertChannels, recipients: TChannelRecipientRecord[]): AlertChannel =>
  AlertChannel.restore({
    id: row.id,
    orgId: row.orgId,
    projectId: row.projectId ?? null,
    name: row.name,
    channelType: row.channelType as AlertChannelType,
    encryptedConfig: row.encryptedConfig,
    workflowIntegrationId: row.workflowIntegrationId ?? null,
    enabled: row.enabled,
    createdByActorId: row.createdByActorId ?? null,
    createdByActorType: row.createdByActorType,
    recipients,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  });

const toRecipientInScope = (row: TRecipientInScope): TRecipientInScope => ({
  channelId: row.channelId,
  orgId: row.orgId,
  projectId: row.projectId ?? null,
  principalType: row.principalType,
  principalId: row.principalId
});

const oldestFirst = <T extends Knex.QueryBuilder>(query: T): T =>
  query.orderBy(`${C}.createdAt`, "asc").orderBy(`${C}.id`, "asc") as T;

const recipientInScopeColumns = (knex: Knex) => [
  knex.ref("channelId").withSchema(R).as("channelId"),
  knex.ref("orgId").withSchema(C).as("orgId"),
  knex.ref("projectId").withSchema(C).as("projectId"),
  knex.ref("principalType").withSchema(R).as("principalType"),
  knex.ref("principalId").withSchema(R).as("principalId")
];

const withRecipients = async (knex: Knex, rows: TAlertChannels[]): Promise<AlertChannel[]> => {
  if (!rows.length) return [];
  const recipients = (await knex(R)
    .where(
      inList(
        knex,
        `${R}.channelId`,
        rows.map((row) => row.id),
        "uuid"
      )
    )
    .select(`${R}.channelId`, `${R}.principalType`, `${R}.principalId`)
    .orderBy(`${R}.channelId`, "asc")
    .orderBy(`${R}.principalType`, "asc")
    .orderBy(`${R}.principalId`, "asc")) as TRecipientRow[];
  const byChannel = new Map<string, TChannelRecipientRecord[]>();
  recipients.forEach((recipient) => {
    const list = byChannel.get(recipient.channelId) ?? [];
    list.push({ principalType: recipient.principalType as AlertPrincipalType, principalId: recipient.principalId });
    byChannel.set(recipient.channelId, list);
  });
  return rows.map((row) => toModel(row, byChannel.get(row.id) ?? []));
};

const insertRecipients = async (knex: Knex, channelId: string, recipients: TChannelRecipientRecord[]) => {
  if (!recipients.length) return;
  await knex(R).insert(
    recipients.map((recipient) => ({
      channelId,
      principalType: recipient.principalType,
      principalId: recipient.principalId
    }))
  );
};

// Undirected channels deliver without recipients, so only directed ones are disabled, and only once emptied.
// Every write that touches a channel's recipients locks the channel rows first, in id order, so an edit and a recipient
// cleanup on the same channel queue behind each other instead of deadlocking.
const lockChannels = async (knex: Knex, channelIds: string[]) => {
  const ids = [...new Set(channelIds)];
  if (!ids.length) return;
  await knex(C)
    .where(inList(knex, `${C}.id`, ids, "uuid"))
    .orderBy(`${C}.id`, "asc")
    .select(`${C}.id`)
    .forUpdate();
};

const disableChannelsWithoutRecipients = async (knex: Knex, deleted: { channelId: string }[]) => {
  const channelIds = [...new Set(deleted.map((row) => row.channelId))];
  if (!channelIds.length) return;
  await knex(C)
    .where(inList(knex, `${C}.id`, channelIds, "uuid"))
    .whereIn(`${C}.channelType`, DIRECTED_ALERT_CHANNEL_TYPES)
    .where(`${C}.enabled`, true)
    .whereNotExists((qb) => void qb.select(knex.raw("1")).from(R).whereRaw(`"${R}"."channelId" = "${C}"."id"`))
    .update({ enabled: false });
};

export class AlertChannelStore implements TAlertChannelStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<AlertChannel | null> {
    try {
      const knex = this.connection.reader(options);
      const row = (await knex(C).where(`${C}.id`, id).first()) as TAlertChannels | undefined;
      if (!row) return null;
      return (await withRecipients(knex, [row]))[0];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find alert channel" });
    }
  }

  async listByAlertId(alertId: string, options?: TReadOptions): Promise<AlertChannel[]> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await oldestFirst(
        knex(C)
          .join(M, `${C}.id`, `${M}.channelId`)
          .where(`${M}.alertId`, alertId)
          .select(selectAllTableCols(C))
          .select(
            knex.raw(
              `coalesce((select json_agg(json_build_object('principalType', r."principalType", 'principalId', r."principalId") order by r."principalType", r."principalId") from ?? r where r."channelId" = ??.id), '[]'::json) as "recipientRows"`,
              [R, C]
            )
          )
      )) as (TAlertChannels & { recipientRows: TChannelRecipientRecord[] })[];
      return rows.map(({ recipientRows, ...row }) => toModel(row, recipientRows));
    } catch (error) {
      throw new DatabaseError({ error, name: "List alert channels by alert" });
    }
  }

  async listByAlertIds(alertIds: string[], options?: TReadOptions): Promise<AlertChannel[]> {
    if (!alertIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await oldestFirst(
        knex(C)
          .whereIn(
            `${C}.id`,
            knex(M)
              .select(`${M}.channelId`)
              .where(inList(knex, `${M}.alertId`, alertIds, "uuid"))
          )
          .select(selectAllTableCols(C))
      )) as TAlertChannels[];
      return await withRecipients(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "List alert channels by alerts" });
    }
  }

  async listByAlertIdForUpdate(alertId: string): Promise<AlertChannel[]> {
    try {
      const knex = this.connection.writer();
      await lockChannels(knex, await knex(M).where(`${M}.alertId`, alertId).pluck<string[]>(`${M}.channelId`));
      const rows = (await oldestFirst(
        knex(C).join(M, `${C}.id`, `${M}.channelId`).where(`${M}.alertId`, alertId).select(selectAllTableCols(C))
      )) as TAlertChannels[];
      return await withRecipients(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "List alert channels by alert for update" });
    }
  }

  async listAlertsByWorkflowIntegration(
    workflowIntegrationId: string,
    options?: TReadOptions
  ): Promise<{ alertId: string; projectId: string | null }[]> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(C)
        .join(M, `${C}.id`, `${M}.channelId`)
        .join(A, `${M}.alertId`, `${A}.id`)
        .where(`${C}.workflowIntegrationId`, workflowIntegrationId)
        .distinct(knex.ref("id").withSchema(A).as("alertId"), knex.ref("projectId").withSchema(A).as("projectId"))
        .orderBy("alertId", "asc")) as { alertId: string; projectId: string | null }[];
      return rows.map((row) => ({ alertId: row.alertId, projectId: row.projectId ?? null }));
    } catch (error) {
      throw new DatabaseError({ error, name: "List alerts by workflow integration" });
    }
  }

  async create(channel: AlertChannel, alertId: string): Promise<AlertChannel> {
    const record = channel.toJSON();
    try {
      const knex = this.connection.writer();
      const [row] = (await knex(C)
        .insert({
          id: record.id,
          orgId: record.orgId,
          projectId: record.projectId,
          name: record.name,
          channelType: record.channelType,
          encryptedConfig: record.encryptedConfig,
          workflowIntegrationId: record.workflowIntegrationId,
          enabled: record.enabled,
          createdByActorId: record.createdByActorId,
          createdByActorType: record.createdByActorType
        } as TAlertChannelsInsert)
        .returning("*")) as TAlertChannels[];
      await insertRecipients(knex, record.id, record.recipients);
      await knex(M).insert({ alertId, channelId: record.id });
      return toModel(row, record.recipients);
    } catch (error) {
      throw new DatabaseError({ error, name: "Create alert channel" });
    }
  }

  async save(channel: AlertChannel): Promise<AlertChannel | null> {
    const record = channel.toJSON();
    let row: TAlertChannels | undefined;
    try {
      const knex = this.connection.writer();
      [row] = (await knex(C)
        .where(`${C}.id`, record.id)
        .update({
          name: record.name,
          encryptedConfig: record.encryptedConfig,
          workflowIntegrationId: record.workflowIntegrationId,
          enabled: record.enabled
        })
        .returning("*")) as TAlertChannels[];
      if (row && channel.hasReplacedRecipients) {
        await knex(R).where(`${R}.channelId`, record.id).delete();
        await insertRecipients(knex, record.id, record.recipients);
      }
      return row ? (await withRecipients(knex, [row]))[0] : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Save alert channel" });
    }
  }

  async deleteByIds(ids: string[]): Promise<void> {
    if (!ids.length) return;
    try {
      const knex = this.connection.writer();
      await lockChannels(knex, ids);
      await knex(C)
        .where(inList(knex, `${C}.id`, ids, "uuid"))
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete alert channels" });
    }
  }

  async listRecipientsByPrincipals(
    principals: { principalType: AlertPrincipalType; principalIds: string[] }[],
    options?: TReadOptions
  ): Promise<TRecipientInScope[]> {
    const groups = principals.filter((group) => group.principalIds.length);
    if (!groups.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(R)
        .join(C, `${C}.id`, `${R}.channelId`)
        .where((qb) => {
          groups.forEach((group) => {
            void qb.orWhere(
              (sub) =>
                void sub
                  .where(`${R}.principalType`, group.principalType)
                  .where(inList(knex, `${R}.principalId`, group.principalIds, "text"))
            );
          });
        })
        .select(recipientInScopeColumns(knex))
        .orderBy(`${R}.channelId`, "asc")
        .orderBy(`${R}.principalType`, "asc")
        .orderBy(`${R}.principalId`, "asc")) as TRecipientInScope[];
      return rows.map(toRecipientInScope);
    } catch (error) {
      throw new DatabaseError({ error, name: "List alert recipients by principals" });
    }
  }

  async deleteRecipients(
    rows: Pick<TRecipientInScope, "channelId" | "principalType" | "principalId">[]
  ): Promise<void> {
    if (!rows.length) return;
    try {
      const knex = this.connection.writer();
      await lockChannels(
        knex,
        rows.map((row) => row.channelId)
      );
      const deleted = (await knex(R)
        .whereRaw(`(??, ??, ??) IN (SELECT * FROM unnest(?::uuid[], ?::text[], ?::text[]))`, [
          `${R}.channelId`,
          `${R}.principalType`,
          `${R}.principalId`,
          rows.map((row) => row.channelId),
          rows.map((row) => row.principalType),
          rows.map((row) => row.principalId)
        ])
        .delete()
        .returning("channelId")) as { channelId: string }[];
      await disableChannelsWithoutRecipients(knex, deleted);
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete alert recipients" });
    }
  }

  async deleteRecipientsByPrincipals(input: {
    principalType: AlertPrincipalType;
    principalIds: string[];
  }): Promise<void> {
    if (!input.principalIds.length) return;
    try {
      const knex = this.connection.writer();
      const matching = () =>
        knex(R)
          .where(`${R}.principalType`, input.principalType)
          .where(inList(knex, `${R}.principalId`, input.principalIds, "text"));
      const channelIds = await matching().distinct().pluck<string[]>(`${R}.channelId`);
      await lockChannels(knex, channelIds);
      // Only the channels locked above: a row added to another channel since then would be deleted unlocked.
      const deleted = (await matching()
        .where(inList(knex, `${R}.channelId`, channelIds, "uuid"))
        .delete()
        .returning("channelId")) as { channelId: string }[];
      await disableChannelsWithoutRecipients(knex, deleted);
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete alert recipients by principals" });
    }
  }

  async listUserRecipients(
    input: { after?: { channelId: string; userId: string }; limit: number },
    options?: TReadOptions
  ): Promise<TRecipientInScope[]> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(R).join(C, `${C}.id`, `${R}.channelId`).where(`${R}.principalType`, AlertPrincipalType.User);
      if (input.after) {
        void query.whereRaw(`(??, ??) > (?::uuid, ?)`, [
          `${R}.channelId`,
          `${R}.principalId`,
          input.after.channelId,
          input.after.userId
        ]);
      }
      const rows = (await query
        .select(recipientInScopeColumns(knex))
        .orderBy(`${R}.channelId`, "asc")
        .orderBy(`${R}.principalId`, "asc")
        .limit(input.limit)) as TRecipientInScope[];
      return rows.map(toRecipientInScope);
    } catch (error) {
      throw new DatabaseError({ error, name: "List alert user recipients" });
    }
  }
}
