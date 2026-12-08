import { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { TUserNotifications } from "@app/db/schemas/user-notifications";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols } from "@app/lib/knex";

import { NotificationType, UserNotification } from "../models/user-notification";
import { TInboxScope, TUserNotificationStore } from "../services/dependencies";

const LIST_TIMEOUT_MS = 2 * 60 * 1000;
const PRUNE_STATEMENT_TIMEOUT_MS = 10 * 60 * 1000;

const toModel = (row: TUserNotifications) =>
  UserNotification.restore({
    id: row.id,
    userId: row.userId,
    orgId: row.orgId ?? null,
    type: row.type as NotificationType,
    title: row.title,
    body: row.body ?? null,
    link: row.link ?? null,
    isRead: row.isRead,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  });

const visibleIn =
  ({ userId, orgId }: TInboxScope) =>
  (query: Knex.QueryBuilder) => {
    void query
      .where(`${TableName.UserNotifications}.userId`, userId)
      .andWhere(
        (qb) =>
          void qb
            .where(`${TableName.UserNotifications}.orgId`, orgId)
            .orWhereNull(`${TableName.UserNotifications}.orgId`)
      );
  };

export class UserNotificationStore implements TUserNotificationStore {
  constructor(private readonly connection: TStoreConnection) {}

  async insert(notifications: UserNotification[]): Promise<void> {
    if (notifications.length === 0) return;
    try {
      await this.connection.writer().batchInsert(
        TableName.UserNotifications,
        notifications.map((notification) => notification.toJSON())
      );
    } catch (error) {
      throw new DatabaseError({ error, name: "UserNotification: insert" });
    }
  }

  async findById(id: string, options?: TReadOptions): Promise<UserNotification | null> {
    try {
      const row = await this.connection.reader(options)(TableName.UserNotifications).where({ id }).first();
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "UserNotification: findById" });
    }
  }

  async listVisible(
    {
      createdFrom,
      createdBefore,
      limit,
      ...scope
    }: TInboxScope & { createdFrom: Date; createdBefore: Date; limit: number },
    options?: TReadOptions
  ): Promise<UserNotification[]> {
    try {
      const rows = await this.connection
        .reader(options)(TableName.UserNotifications)
        .where(visibleIn(scope))
        .andWhere(`${TableName.UserNotifications}.createdAt`, ">=", createdFrom)
        .andWhere(`${TableName.UserNotifications}.createdAt`, "<", createdBefore)
        .select(selectAllTableCols(TableName.UserNotifications))
        .orderBy(`${TableName.UserNotifications}.createdAt`, "desc")
        .limit(limit)
        .timeout(LIST_TIMEOUT_MS);
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "UserNotification: listVisible" });
    }
  }

  async save(notification: UserNotification): Promise<UserNotification | null> {
    try {
      const [row] = await this.connection
        .writer()(TableName.UserNotifications)
        .where({ id: notification.id })
        .update({ isRead: notification.isRead })
        .returning("*");
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "UserNotification: save" });
    }
  }

  async delete(notification: UserNotification): Promise<void> {
    try {
      await this.connection.writer()(TableName.UserNotifications).where({ id: notification.id }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "UserNotification: delete" });
    }
  }

  async markAllVisibleAsRead(scope: TInboxScope): Promise<void> {
    try {
      await this.connection.writer()(TableName.UserNotifications).where(visibleIn(scope)).update({ isRead: true });
    } catch (error) {
      throw new DatabaseError({ error, name: "UserNotification: markAllVisibleAsRead" });
    }
  }

  async deleteVisibleRead(scope: TInboxScope): Promise<void> {
    try {
      await this.connection
        .writer()(TableName.UserNotifications)
        .where(visibleIn(scope))
        .andWhere(`${TableName.UserNotifications}.isRead`, true)
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "UserNotification: deleteVisibleRead" });
    }
  }

  async deleteCreatedBefore(cutoff: Date, limit: number): Promise<number> {
    try {
      const writer = this.connection.writer();
      await writer.raw(`SET LOCAL statement_timeout = ${PRUNE_STATEMENT_TIMEOUT_MS}`);
      return await writer(TableName.UserNotifications)
        .whereIn("id", (qb) => {
          void qb
            .select("id")
            .from(TableName.UserNotifications)
            .where("createdAt", "<", cutoff)
            .orderBy("createdAt", "desc")
            .limit(limit);
        })
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "UserNotification: deleteCreatedBefore" });
    }
  }
}
