import { TableName, TDelegatedApprovalRequests } from "@app/db/schemas";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { selectAllTableCols } from "@app/lib/knex";
import { logger } from "@app/lib/logger";

import {
  DelegatedApprovalRequestDetailsSchema,
  TDelegatedApprovalRequestDetails
} from "../models/delegated-approval-details";
import { DelegatedApprovalRequest } from "../models/delegated-approval-request";
import { DelegatedApprovalPolicyType, DelegatedApprovalRequestStatus } from "../models/delegated-enums";
import { DelegatedRequestTransition } from "../models/delegated-request-transition";
import { TDelegatedApprovalRequestInScope, TDelegatedApprovalRequestStore } from "../services/dependencies";

const D = TableName.DelegatedApprovalRequests;
const Q = TableName.ApprovalRequests;

// A row whose details cannot be read is served as if it had none, so one bad row cannot take the
// request list down with it.
export const parseDelegatedApprovalRequestDetails = (
  row: Pick<TDelegatedApprovalRequests, "id" | "details">
): TDelegatedApprovalRequestDetails => {
  const parsed = DelegatedApprovalRequestDetailsSchema.safeParse(row.details ?? {});
  if (parsed.success) return parsed.data;

  logger.warn(
    { issues: parsed.error.issues },
    `Delegated approval request has unreadable details, treating them as empty [delegatedRequestId=${row.id}]`
  );
  return {};
};

const toModel = (row: TDelegatedApprovalRequests) =>
  DelegatedApprovalRequest.restore({
    id: row.id,
    requestId: row.requestId,
    providerType: row.providerType as DelegatedApprovalPolicyType,
    status: row.status as DelegatedApprovalRequestStatus,
    details: parseDelegatedApprovalRequestDetails(row),
    encryptedCallbackToken: row.encryptedCallbackToken ?? null,
    providerRequestId: row.providerRequestId ?? null,
    callbackAttempts: row.callbackAttempts,
    decisionReadRequestedAt: row.decisionReadRequestedAt ?? null,
    dispatchEventId: row.dispatchEventId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  });

export class DelegatedApprovalRequestStore implements TDelegatedApprovalRequestStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<DelegatedApprovalRequest | null> {
    try {
      const row = (await this.connection.reader(options)(D).where({ id }).first()) as
        | TDelegatedApprovalRequests
        | undefined;
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find delegated approval request" });
    }
  }

  async findByRequestId(requestId: string, options?: TReadOptions): Promise<DelegatedApprovalRequest | null> {
    try {
      const row = (await this.connection.reader(options)(D).where({ requestId }).first()) as
        | TDelegatedApprovalRequests
        | undefined;
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find delegated approval request by request" });
    }
  }

  async listByRequestIds(requestIds: string[], options?: TReadOptions): Promise<DelegatedApprovalRequest[]> {
    if (!requestIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(D).where(
        inList(knex, `${D}.requestId`, requestIds, "uuid")
      )) as TDelegatedApprovalRequests[];
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "List delegated approval requests by request ids" });
    }
  }

  async findByProviderRequestId(
    providerRequestId: string,
    options?: TReadOptions
  ): Promise<TDelegatedApprovalRequestInScope | null> {
    try {
      const knex = this.connection.reader(options);
      const row = (await knex(D)
        .join(Q, `${D}.requestId`, `${Q}.id`)
        .where(`${D}.providerRequestId`, providerRequestId)
        .select(selectAllTableCols(D))
        .select(knex.ref("organizationId").withSchema(Q).as("approvalRequestOrganizationId"))
        .select(knex.ref("projectId").withSchema(Q).as("approvalRequestProjectId"))
        .first()) as
        | (TDelegatedApprovalRequests & { approvalRequestOrganizationId: string; approvalRequestProjectId: string })
        | undefined;
      if (!row) return null;
      const { approvalRequestOrganizationId, approvalRequestProjectId, ...request } = row;
      return {
        request: toModel(request),
        organizationId: approvalRequestOrganizationId,
        projectId: approvalRequestProjectId
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find delegated approval request by provider request id" });
    }
  }

  async create(request: DelegatedApprovalRequest): Promise<DelegatedApprovalRequest> {
    const record = request.toJSON();
    try {
      const [row] = (await this.connection
        .writer()<TDelegatedApprovalRequests>(D)
        .insert({
          id: record.id,
          requestId: record.requestId,
          providerType: record.providerType,
          status: record.status,
          details: JSON.stringify(record.details),
          dispatchEventId: record.dispatchEventId
        })
        .returning("*")) as TDelegatedApprovalRequests[];
      return toModel(row);
    } catch (error) {
      if (hasPostgresErrorCode(error, DatabaseErrorCode.UniqueViolation)) {
        throw new RuleViolationError({
          message: `Approval request with ID '${record.requestId}' already has a delegated approval request`,
          cause: error
        });
      }
      if (hasPostgresErrorCode(error, DatabaseErrorCode.ForeignKeyViolation)) {
        throw new EntityNotFoundError({
          message: `Approval request with ID '${record.requestId}' not found`,
          cause: error
        });
      }
      throw new DatabaseError({ error, name: "Create delegated approval request" });
    }
  }

  async apply(id: string, transition: DelegatedRequestTransition): Promise<DelegatedApprovalRequest | null> {
    const { expected, columns, details } = transition.toJSON();
    try {
      const knex = this.connection.writer();
      const patch = JSON.stringify(details);
      const [row] = (await knex(D)
        .where({ id, ...expected })
        .update({
          ...columns,
          ...(patch !== "{}" ? { details: knex.raw(`COALESCE("details", '{}'::jsonb) || ?::jsonb`, [patch]) } : {})
        })
        .returning("*")) as TDelegatedApprovalRequests[];
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Update delegated approval request" });
    }
  }

  async issueCallbackToken(id: string, encryptedCallbackToken: Buffer): Promise<boolean> {
    try {
      const rows = await this.connection
        .writer()(D)
        .where({ id })
        .whereNull("encryptedCallbackToken")
        .update({ encryptedCallbackToken })
        .returning("id");
      return rows.length > 0;
    } catch (error) {
      throw new DatabaseError({ error, name: "Issue delegated approval callback token" });
    }
  }

  // Concurrent claims on one row serialize on its lock, and the loser re-evaluates the WHERE against the
  // winner's write, so only one caller gets the row back.
  async claimDecisionRead(
    id: string,
    { staleBefore, now }: { staleBefore: Date; now: Date }
  ): Promise<DelegatedApprovalRequest | null> {
    try {
      const [row] = (await this.connection
        .writer()(D)
        .where({ id, status: DelegatedApprovalRequestStatus.WaitingApproval })
        .where((qb) => {
          void qb.whereNull("decisionReadRequestedAt").orWhere("decisionReadRequestedAt", "<", staleBefore);
        })
        .update({ decisionReadRequestedAt: now })
        .returning("*")) as TDelegatedApprovalRequests[];
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Claim delegated approval decision read" });
    }
  }

  async incrementCallbackAttempts(id: string): Promise<DelegatedApprovalRequest | null> {
    try {
      const [row] = (await this.connection
        .writer()(D)
        .where({ id })
        .increment("callbackAttempts", 1)
        .returning("*")) as TDelegatedApprovalRequests[];
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Count delegated approval callback attempt" });
    }
  }
}
