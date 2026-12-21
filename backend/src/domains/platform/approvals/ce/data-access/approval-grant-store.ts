import { TableName, TApprovalRequestGrants, TApprovalRequestGrantsInsert } from "@app/db/schemas";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { StateConflictError } from "@app/domains/lib/errors";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols } from "@app/lib/knex";

import { ApprovalGrant } from "../models/approval-grant";
import { ApprovalRequestGrantStatus } from "../models/enums";
import { TApprovalGrantStore, TGrantFilter } from "../services/dependencies";

const G = TableName.ApprovalRequestGrants;
const Q = TableName.ApprovalRequests;

const toModel = (row: TApprovalRequestGrants) =>
  ApprovalGrant.restore({
    id: row.id,
    projectId: row.projectId,
    requestId: row.requestId ?? null,
    type: row.type,
    status: row.status as ApprovalRequestGrantStatus,
    attributes: row.attributes,
    granteeUserId: row.granteeUserId ?? null,
    granteeMachineIdentityId: row.granteeMachineIdentityId ?? null,
    isBreakGlass: Boolean(row.isBreakGlass),
    bypassReason: row.bypassReason ?? null,
    createdAt: row.createdAt ?? null,
    expiresAt: row.expiresAt ?? null,
    revokedAt: row.revokedAt ?? null,
    revokedByUserId: row.revokedByUserId ?? null,
    revocationReason: row.revocationReason ?? null
  });

export class ApprovalGrantStore implements TApprovalGrantStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<ApprovalGrant | null> {
    try {
      const row = (await this.connection.reader(options)(G).where({ id }).first()) as
        | TApprovalRequestGrants
        | undefined;
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval grant" });
    }
  }

  async findByIdForUpdate(id: string): Promise<ApprovalGrant | null> {
    try {
      const row = (await this.connection.writer()(G).where({ id }).forUpdate().first()) as
        | TApprovalRequestGrants
        | undefined;
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval grant for update" });
    }
  }

  async list(filter: TGrantFilter, options?: TReadOptions): Promise<ApprovalGrant[]> {
    try {
      const query = this.connection.reader(options)(G).where({ type: filter.type, projectId: filter.projectId });
      if (filter.status) void query.where({ status: filter.status });
      if (filter.grantee) {
        void query.where(
          filter.grantee.isMachineIdentity
            ? { granteeMachineIdentityId: filter.grantee.id }
            : { granteeUserId: filter.grantee.id }
        );
      }
      return ((await query) as TApprovalRequestGrants[]).map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "List approval grants" });
    }
  }

  // Grants have no scope of their own, they take the scope of the request that issued them.
  async listByScope(
    filter: { type: string; projectId: string; scopeType: string | null; scopeId: string | null },
    options?: TReadOptions
  ): Promise<ApprovalGrant[]> {
    try {
      const query = this.connection
        .reader(options)(G)
        .leftJoin(Q, `${Q}.id`, `${G}.requestId`)
        .where(`${G}.projectId`, filter.projectId)
        .where(`${G}.type`, filter.type)
        .select(selectAllTableCols(G));
      if (filter.scopeType === null) {
        void query.whereNull(`${Q}.scopeType`);
      } else {
        void query.where(`${Q}.scopeType`, filter.scopeType).where(`${Q}.scopeId`, filter.scopeId as string);
      }
      return ((await query) as TApprovalRequestGrants[]).map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "List approval grants by scope" });
    }
  }

  async listByRequestIds(requestIds: string[], options?: TReadOptions): Promise<ApprovalGrant[]> {
    if (!requestIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(G).where(
        inList(knex, `${G}.requestId`, requestIds, "uuid")
      )) as TApprovalRequestGrants[];
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "List approval grants by request ids" });
    }
  }

  // Subquery, not a list of ids: a policy can have more requests than one statement can bind.
  async listActiveByPolicy(policyId: string, options?: TReadOptions): Promise<ApprovalGrant[]> {
    try {
      const reader = this.connection.reader(options);
      const rows = (await reader(G)
        .where("status", ApprovalRequestGrantStatus.Active)
        .whereIn("requestId", reader(Q).where({ policyId }).select("id"))) as TApprovalRequestGrants[];
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "List active approval grants by policy" });
    }
  }

  async create(grant: ApprovalGrant): Promise<ApprovalGrant> {
    try {
      const record = grant.toJSON();
      const [row] = (await this.connection
        .writer()(G)
        .insert({
          id: record.id,
          projectId: record.projectId,
          requestId: record.requestId,
          type: record.type,
          status: record.status,
          attributes: JSON.stringify(record.attributes),
          granteeUserId: record.granteeUserId,
          granteeMachineIdentityId: record.granteeMachineIdentityId,
          isBreakGlass: record.isBreakGlass,
          bypassReason: record.bypassReason,
          expiresAt: record.expiresAt
        } as TApprovalRequestGrantsInsert)
        .returning("*")) as TApprovalRequestGrants[];
      return toModel(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Create approval grant" });
    }
  }

  // Only revocation changes a grant, and only from the status it was read with (optimistic check).
  async save(grant: ApprovalGrant): Promise<ApprovalGrant> {
    let row: TApprovalRequestGrants | undefined;
    try {
      const record = grant.toJSON();
      [row] = (await this.connection
        .writer()(G)
        .where({ id: record.id, status: grant.persistedStatus as string })
        .update({
          status: record.status,
          revokedAt: record.revokedAt,
          revokedByUserId: record.revokedByUserId,
          revocationReason: record.revocationReason
        })
        .returning("*")) as TApprovalRequestGrants[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Save approval grant" });
    }
    if (!row) throw new StateConflictError({ message: "Grant is not active" });
    return toModel(row);
  }

  async expireOverdue(now: Date): Promise<number> {
    try {
      return await this.connection
        .writer()(G)
        .where("status", ApprovalRequestGrantStatus.Active)
        .whereNotNull("expiresAt")
        .where("expiresAt", "<", now)
        .update({ status: ApprovalRequestGrantStatus.Expired });
    } catch (error) {
      throw new DatabaseError({ error, name: "Mark expired approval grants" });
    }
  }

  async revokeActiveByIds(ids: string[], now: Date): Promise<number> {
    try {
      return await this.connection
        .writer()(G)
        .whereIn("id", ids)
        .where("status", ApprovalRequestGrantStatus.Active)
        .update({ status: ApprovalRequestGrantStatus.Revoked, revokedAt: now });
    } catch (error) {
      throw new DatabaseError({ error, name: "Revoke approval grants" });
    }
  }
}
