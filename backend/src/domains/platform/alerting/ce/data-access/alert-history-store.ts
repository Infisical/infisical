import { TableName } from "@app/db/schemas";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { AlertHistoryEntry } from "../models/alert-history-entry";
import { AlertRunStatus } from "../models/enums";
import { TAlertHistoryStore, TDeliveredTarget, TRecentlyAlertedTarget } from "../services/dependencies";

const PRUNE_STATEMENT_TIMEOUT_MS = 30_000;

export class AlertHistoryStore implements TAlertHistoryStore {
  constructor(private readonly connection: TStoreConnection) {}

  async create(entry: AlertHistoryEntry): Promise<void> {
    const record = entry.toJSON();
    try {
      const knex = this.connection.writer();
      await knex(TableName.AlertHistory).insert({
        id: record.id,
        alertId: record.alertId,
        status: record.status,
        eventId: record.eventId
      } as never);
      if (record.deliveries.length > 0) {
        await knex(TableName.AlertHistoryTarget).insert(
          record.deliveries.map((delivery) => ({
            alertHistoryId: record.id,
            targetId: delivery.targetId,
            channelId: delivery.channelId,
            channelType: delivery.channelType,
            status: delivery.status
          }))
        );
      }
    } catch (error) {
      throw new DatabaseError({ error, name: "Create alert history entry" });
    }
  }

  async listRecentlyAlertedTargets(
    input: { alertId: string; targetIds: string[]; since: Date },
    options?: TReadOptions
  ): Promise<TRecentlyAlertedTarget[]> {
    if (input.targetIds.length === 0) return [];
    try {
      const knex = this.connection.reader(options);
      return (await knex(`${TableName.AlertHistory} as hist`)
        .join(`${TableName.AlertHistoryTarget} as tgt`, "hist.id", "tgt.alertHistoryId")
        .where("hist.alertId", input.alertId)
        .where("hist.triggeredAt", ">=", input.since)
        .where("tgt.status", AlertRunStatus.Success)
        .whereNotNull("tgt.channelId")
        .where(inList(knex, "tgt.targetId", input.targetIds, "text"))
        .distinct("tgt.channelId", "tgt.targetId")
        .select("tgt.channelId", "tgt.targetId")) as TRecentlyAlertedTarget[];
    } catch (error) {
      throw new DatabaseError({ error, name: "List recently alerted targets" });
    }
  }

  async listDeliveredChannelIdsForEvent(
    input: { alertId: string; eventId: string },
    options?: TReadOptions
  ): Promise<string[]> {
    try {
      const rows = (await this.connection
        .reader(options)(`${TableName.AlertHistory} as hist`)
        .join(`${TableName.AlertHistoryTarget} as tgt`, "hist.id", "tgt.alertHistoryId")
        .where("hist.alertId", input.alertId)
        .where("hist.eventId", input.eventId)
        .where("tgt.status", AlertRunStatus.Success)
        .whereNotNull("tgt.channelId")
        .distinct("tgt.channelId")
        .select("tgt.channelId")) as { channelId: string }[];
      return rows.map((row) => row.channelId);
    } catch (error) {
      throw new DatabaseError({ error, name: "List delivered channel ids for event" });
    }
  }

  async listDeliveredTargets(
    input: { alertId: string; channelIds: string[]; since: Date; targetIds: string[] },
    options?: TReadOptions
  ): Promise<TDeliveredTarget[]> {
    const { alertId, channelIds, since, targetIds } = input;
    if (channelIds.length === 0 || targetIds.length === 0) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(`${TableName.AlertHistory} as hist`)
        .join(`${TableName.AlertHistoryTarget} as tgt`, "hist.id", "tgt.alertHistoryId")
        .where("hist.alertId", alertId)
        .where("tgt.status", AlertRunStatus.Success)
        .where(inList(knex, "tgt.channelId", channelIds, "uuid"))
        .where(inList(knex, "tgt.targetId", targetIds, "text"))
        .groupBy("tgt.targetId")
        .havingRaw(`count(distinct "tgt"."channelId") >= ?`, [channelIds.length])
        .select("tgt.targetId")
        .max("hist.triggeredAt as lastDeliveredAt")
        .select(
          knex.raw(
            `count(distinct "tgt"."channelId") filter (where "hist"."triggeredAt" >= ?) >= ? as "deliveredOnEveryChannelSince"`,
            [since, channelIds.length]
          )
        )) as { targetId: string; lastDeliveredAt: Date; deliveredOnEveryChannelSince: boolean }[];
      return rows.map((row) => ({
        targetId: row.targetId,
        lastDeliveredAt: row.lastDeliveredAt,
        deliveredOnEveryChannelSince: row.deliveredOnEveryChannelSince
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "List delivered targets" });
    }
  }

  async listLatestRuns(
    alertIds: string[],
    options?: TReadOptions
  ): Promise<{ alertId: string; triggeredAt: Date; status: AlertRunStatus }[]> {
    if (alertIds.length === 0) return [];
    try {
      const knex = this.connection.reader(options);
      return (await knex(TableName.AlertHistory)
        .where(inList(knex, "alertId", alertIds, "uuid"))
        .distinctOn("alertId")
        .select("alertId", "triggeredAt", "status")
        .orderBy([{ column: "alertId" }, { column: "triggeredAt", order: "desc" }])) as {
        alertId: string;
        triggeredAt: Date;
        status: AlertRunStatus;
      }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "List latest alert runs" });
    }
  }

  async deleteBatchOlderThan(before: Date, limit: number): Promise<number> {
    try {
      const knex = this.connection.writer();
      await knex.raw(`SET LOCAL statement_timeout = ${PRUNE_STATEMENT_TIMEOUT_MS}`);
      return await knex(TableName.AlertHistory)
        .whereIn("id", (qb) => {
          void qb
            .select("id")
            .from(TableName.AlertHistory)
            .where("triggeredAt", "<", before)
            .orderBy("triggeredAt", "asc")
            .limit(limit);
        })
        .del();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete alert history batch" });
    }
  }
}
