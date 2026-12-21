import { Knex } from "knex";

import { TableName, TAlerts, TAlertsInsert } from "@app/db/schemas";
import { inList, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { StateConflictError } from "@app/domains/lib/errors";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresConstraintViolation } from "@app/lib/errors/postgres";
import { selectAllTableCols } from "@app/lib/knex";

import { Alert } from "../models/alert";
import { AlertChannelType, AlertPrincipalType, AlertTriggerType } from "../models/enums";
import { TAlertEventScope, TAlertSelector, TAlertStore } from "../services/dependencies";

const A = TableName.Alert;
const M = TableName.AlertChannelMembership;
const C = TableName.AlertChannel;
const R = TableName.AlertChannelRecipient;

const SINGLE_ALERT_PER_EVENT_INDEX = "alert_unique_single_per_event";

const toModel = (row: TAlerts, channelIds: string[]): Alert =>
  Alert.restore({
    id: row.id,
    orgId: row.orgId,
    projectId: row.projectId ?? null,
    resourceType: row.resourceType,
    resourceId: row.resourceId ?? null,
    eventType: row.eventType,
    triggerType: row.triggerType as AlertTriggerType,
    name: row.name,
    description: row.description ?? null,
    condition: row.condition ?? null,
    enabled: row.enabled,
    createdByActorId: row.createdByActorId ?? null,
    createdByActorType: row.createdByActorType,
    channelIds,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  });

// pg sends a JS array as a Postgres array and a string as text, so jsonb gets the JSON text instead.
const toJsonb = (value: unknown) => (value === null || value === undefined ? null : JSON.stringify(value));

const duplicateOr = (error: unknown, name: string) =>
  hasPostgresConstraintViolation(error, DatabaseErrorCode.UniqueViolation, SINGLE_ALERT_PER_EVENT_INDEX)
    ? new StateConflictError({ message: "An alert for this resource and event already exists", cause: error })
    : new DatabaseError({ error, name });

const oldestFirst = <T extends Knex.QueryBuilder>(query: T): T =>
  query.orderBy(`${A}.createdAt`, "asc").orderBy(`${A}.id`, "asc") as T;

const enabledChannelExists = (knex: Knex) => (qb: Knex.QueryBuilder) =>
  void qb
    .select(knex.raw("1"))
    .from(M)
    .join(C, `${M}.channelId`, `${C}.id`)
    .whereRaw(`"${M}"."alertId" = "${A}"."id"`)
    .where(`${C}.enabled`, true);

// Rows inserted by one statement share createdAt, so channelId breaks the tie.
const withChannelIds = async (knex: Knex, rows: TAlerts[]): Promise<Alert[]> => {
  if (!rows.length) return [];
  const memberships = (await knex(M)
    .where(
      inList(
        knex,
        `${M}.alertId`,
        rows.map((row) => row.id),
        "uuid"
      )
    )
    .select(`${M}.alertId`, `${M}.channelId`)
    .orderBy(`${M}.createdAt`, "asc")
    .orderBy(`${M}.channelId`, "asc")) as { alertId: string; channelId: string }[];
  const channelIds = new Map<string, string[]>();
  memberships.forEach(({ alertId, channelId }) => {
    const ids = channelIds.get(alertId) ?? [];
    ids.push(channelId);
    channelIds.set(alertId, ids);
  });
  return rows.map((row) => toModel(row, channelIds.get(row.id) ?? []));
};

// A listed channel not created yet is attached by AlertChannelStore.create instead.
const attachExistingChannels = async (knex: Knex, alertId: string, channelIds: string[]): Promise<void> => {
  if (!channelIds.length) return;
  await knex.raw(
    `INSERT INTO ?? ("alertId", "channelId")
     SELECT ?::uuid, ?? FROM ?? WHERE ?? = ANY(?::uuid[])
     ON CONFLICT ("alertId", "channelId") DO NOTHING`,
    [M, alertId, `${C}.id`, C, `${C}.id`, channelIds]
  );
};

export class AlertStore implements TAlertStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<Alert | null> {
    try {
      const knex = this.connection.reader(options);
      const row = (await knex(A).where(`${A}.id`, id).first()) as TAlerts | undefined;
      if (!row) return null;
      return (await withChannelIds(knex, [row]))[0];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find alert" });
    }
  }

  async findByIdForUpdate(id: string): Promise<Alert | null> {
    try {
      const knex = this.connection.writer();
      const row = (await knex(A).where(`${A}.id`, id).forUpdate().first()) as TAlerts | undefined;
      if (!row) return null;
      return (await withChannelIds(knex, [row]))[0];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find alert for update" });
    }
  }

  async listEnabledScheduledByResourceType(resourceType: string, options?: TReadOptions): Promise<Alert[]> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await oldestFirst(
        knex(A)
          .where(`${A}.resourceType`, resourceType)
          .where(`${A}.triggerType`, AlertTriggerType.Scheduled)
          .where(`${A}.enabled`, true)
          .whereExists(enabledChannelExists(knex))
          .select(selectAllTableCols(A))
      )) as TAlerts[];
      return await withChannelIds(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "List enabled scheduled alerts by resource type" });
    }
  }

  async listEnabledForEvent(scope: TAlertEventScope, options?: TReadOptions): Promise<Alert[]> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(A)
        .where(`${A}.orgId`, scope.orgId)
        .where(`${A}.resourceType`, scope.resourceType)
        .where(`${A}.eventType`, scope.eventType)
        .where(`${A}.triggerType`, AlertTriggerType.Event)
        .where(`${A}.enabled`, true)
        .whereExists(enabledChannelExists(knex));

      if (scope.resourceId) void query.where(`${A}.resourceId`, scope.resourceId);
      else void query.whereNull(`${A}.resourceId`);

      if (scope.projectId) {
        const { projectId } = scope;
        void query.where((qb) => void qb.where(`${A}.projectId`, projectId).orWhereNull(`${A}.projectId`));
      }

      const rows = (await oldestFirst(query.select(selectAllTableCols(A)))) as TAlerts[];
      return await withChannelIds(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "List enabled alerts for event" });
    }
  }

  async listByScope(
    filter: {
      orgId: string;
      resourceType: string;
      projectId?: string | null;
      resourceId?: string | null;
      enabled?: boolean;
    },
    options?: TReadOptions
  ): Promise<Alert[]> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(A).where(`${A}.orgId`, filter.orgId).where(`${A}.resourceType`, filter.resourceType);

      if (filter.projectId) void query.where(`${A}.projectId`, filter.projectId);
      else void query.whereNull(`${A}.projectId`);
      if (filter.resourceId === null) void query.whereNull(`${A}.resourceId`);
      else if (filter.resourceId !== undefined) void query.where(`${A}.resourceId`, filter.resourceId);
      if (filter.enabled !== undefined) void query.where(`${A}.enabled`, filter.enabled);

      const rows = (await oldestFirst(query.select(selectAllTableCols(A)))) as TAlerts[];
      return await withChannelIds(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "List alerts by scope" });
    }
  }

  async listByChannelId(channelId: string, options?: TReadOptions): Promise<Alert[]> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await oldestFirst(
        knex(A).join(M, `${A}.id`, `${M}.alertId`).where(`${M}.channelId`, channelId).select(selectAllTableCols(A))
      )) as TAlerts[];
      return await withChannelIds(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "List alerts by channel" });
    }
  }

  async findScopedDuplicate(
    scope: { orgId: string; projectId: string | null; resourceType: string; resourceId: string; eventType: string },
    options?: TReadOptions
  ): Promise<Alert | null> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(A)
        .where(`${A}.orgId`, scope.orgId)
        .where(`${A}.resourceType`, scope.resourceType)
        .where(`${A}.eventType`, scope.eventType);

      if (scope.projectId) void query.where(`${A}.projectId`, scope.projectId);
      else void query.whereNull(`${A}.projectId`);
      if (scope.resourceId) void query.where(`${A}.resourceId`, scope.resourceId);
      else void query.whereNull(`${A}.resourceId`);

      const row = (await query.select(selectAllTableCols(A)).first()) as TAlerts | undefined;
      if (!row) return null;
      return (await withChannelIds(knex, [row]))[0];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find scoped duplicate alert" });
    }
  }

  async countForResource(input: {
    orgId: string;
    projectId: string | null;
    resourceType: string;
    resourceId: string;
  }): Promise<number> {
    try {
      const query = this.connection
        .writer()(A)
        .where(`${A}.orgId`, input.orgId)
        .where(`${A}.resourceType`, input.resourceType)
        .where(`${A}.resourceId`, input.resourceId);

      if (input.projectId) void query.where(`${A}.projectId`, input.projectId);
      else void query.whereNull(`${A}.projectId`);

      const result = (await query.count("* as count").first()) as { count?: string | number } | undefined;
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count alerts for resource" });
    }
  }

  // Platform-created alerts (defaults for syncs, rotations, scanning sources) were never asked for, so they don't count.
  async countInScope(input: {
    orgId: string;
    projectId: string | null;
    excludeResourceTypes: string[];
  }): Promise<number> {
    try {
      const query = this.connection
        .writer()(A)
        .where(`${A}.orgId`, input.orgId)
        .whereNot(`${A}.createdByActorType`, ActorType.PLATFORM);
      if (input.excludeResourceTypes.length) void query.whereNotIn(`${A}.resourceType`, input.excludeResourceTypes);
      if (input.projectId) void query.where(`${A}.projectId`, input.projectId);
      else void query.whereNull(`${A}.projectId`);

      const result = (await query.count("* as count").first()) as { count?: string | number } | undefined;
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count alerts in scope" });
    }
  }

  async listBySelector(selector: TAlertSelector, options?: TReadOptions): Promise<Alert[]> {
    if ("ids" in selector ? !selector.ids.length : !selector.resourceIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const query = knex(A);
      if ("ids" in selector) {
        void query.where(inList(knex, `${A}.id`, selector.ids, "uuid"));
      } else {
        void query
          .where(`${A}.resourceType`, selector.resourceType)
          .where(inList(knex, `${A}.resourceId`, selector.resourceIds, "text"));
        if (selector.orgId) void query.where(`${A}.orgId`, selector.orgId);
        if (selector.projectId) void query.where(`${A}.projectId`, selector.projectId);
      }
      const rows = (await oldestFirst(query.select(selectAllTableCols(A)))) as TAlerts[];
      return await withChannelIds(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "List alerts by selector" });
    }
  }

  async listByResourceTypeForUpdate(input: { resourceType: string; projectId: string }): Promise<Alert[]> {
    try {
      const knex = this.connection.writer();
      const rows = (await knex(A)
        .where(`${A}.resourceType`, input.resourceType)
        .where(`${A}.projectId`, input.projectId)
        .orderBy(`${A}.id`, "asc")
        .forUpdate()) as TAlerts[];
      return await withChannelIds(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "List alerts by resource type for update" });
    }
  }

  async listResourceIds(
    input: { resourceType: string; afterResourceId?: string; limit: number },
    options?: TReadOptions
  ): Promise<string[]> {
    try {
      const query = this.connection
        .reader(options)(A)
        .where(`${A}.resourceType`, input.resourceType)
        .whereNotNull(`${A}.resourceId`);
      if (input.afterResourceId !== undefined) void query.where(`${A}.resourceId`, ">", input.afterResourceId);

      const rows = (await query.distinct(`${A}.resourceId`).orderBy(`${A}.resourceId`, "asc").limit(input.limit)) as {
        resourceId: string;
      }[];
      return rows.map((row) => row.resourceId);
    } catch (error) {
      throw new DatabaseError({ error, name: "List alert resource ids" });
    }
  }

  async listRecipientsForResources(
    input: {
      resourceType: string;
      resourceIds: string[];
      channelType: AlertChannelType;
      principalType: AlertPrincipalType;
    },
    options?: TReadOptions
  ): Promise<{ resourceId: string; principalId: string }[]> {
    if (!input.resourceIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      return (await knex(A)
        .join(M, `${A}.id`, `${M}.alertId`)
        .join(C, `${M}.channelId`, `${C}.id`)
        .join(R, `${C}.id`, `${R}.channelId`)
        .where(`${A}.resourceType`, input.resourceType)
        .where(inList(knex, `${A}.resourceId`, input.resourceIds, "text"))
        .where(`${C}.channelType`, input.channelType)
        .where(`${R}.principalType`, input.principalType)
        .distinct(
          knex.ref("resourceId").withSchema(A).as("resourceId"),
          knex.ref("principalId").withSchema(R).as("principalId")
        )) as { resourceId: string; principalId: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "List alert recipients for resources" });
    }
  }

  async create(alert: Alert): Promise<Alert> {
    const record = alert.toJSON();
    try {
      const knex = this.connection.writer();
      const [row] = (await knex(A)
        .insert({
          id: record.id,
          orgId: record.orgId,
          projectId: record.projectId,
          resourceType: record.resourceType,
          resourceId: record.resourceId,
          eventType: record.eventType,
          triggerType: record.triggerType,
          name: record.name,
          description: record.description,
          condition: toJsonb(record.condition),
          enabled: record.enabled,
          createdByActorId: record.createdByActorId,
          createdByActorType: record.createdByActorType
        } as TAlertsInsert)
        .returning("*")) as TAlerts[];
      await attachExistingChannels(knex, record.id, record.channelIds);
      return toModel(row, record.channelIds);
    } catch (error) {
      throw duplicateOr(error, "Create alert");
    }
  }

  async save(alert: Alert): Promise<Alert | null> {
    const record = alert.toJSON();
    let row: TAlerts | undefined;
    try {
      const knex = this.connection.writer();
      [row] = (await knex(A)
        .where(`${A}.id`, record.id)
        .update({
          name: record.name,
          description: record.description,
          condition: toJsonb(record.condition),
          enabled: record.enabled
        })
        .returning("*")) as TAlerts[];
      if (row) {
        await knex(M)
          .where(`${M}.alertId`, record.id)
          .whereNot(inList(knex, `${M}.channelId`, record.channelIds, "uuid"))
          .delete();
        await attachExistingChannels(knex, record.id, record.channelIds);
      }
    } catch (error) {
      throw new DatabaseError({ error, name: "Save alert" });
    }
    return row ? toModel(row, record.channelIds) : null;
  }

  async moveToResource(input: { resourceType: string; fromResourceId: string; toResourceId: string }): Promise<void> {
    try {
      await this.connection
        .writer()(A)
        .where(`${A}.resourceType`, input.resourceType)
        .where(`${A}.resourceId`, input.fromResourceId)
        .update({ resourceId: input.toResourceId });
    } catch (error) {
      throw duplicateOr(error, "Move alerts to resource");
    }
  }

  async deleteByIds(ids: string[]): Promise<number> {
    if (!ids.length) return 0;
    try {
      const knex = this.connection.writer();
      // Locked in id order first, as an edit locks its alert before its channels, so two deletes never deadlock.
      await knex(A)
        .where(inList(knex, `${A}.id`, ids, "uuid"))
        .orderBy(`${A}.id`, "asc")
        .select(`${A}.id`)
        .forUpdate();
      return await knex(A)
        .where(inList(knex, `${A}.id`, ids, "uuid"))
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete alerts" });
    }
  }
}
