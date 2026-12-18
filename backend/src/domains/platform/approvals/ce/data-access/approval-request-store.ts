import { Knex } from "knex";

import {
  TableName,
  TApprovalRequestApprovals,
  TApprovalRequests,
  TApprovalRequestsInsert,
  TApprovalRequestSteps
} from "@app/db/schemas";
import { inList, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { StateConflictError } from "@app/domains/lib/errors";
import { DatabaseError } from "@app/lib/errors";

import { ApprovalRequest, TApprovalRequestRecord, TRequestPayloadEnvelope } from "../models/approval-request";
import { Approver, TApproverRecord } from "../models/approver";
import {
  ApprovalRequestApprovalDecision,
  ApprovalRequestStatus,
  ApprovalRequestStepStatus,
  ApprovalReviewMode
} from "../models/enums";
import { TRequestStepRecord } from "../models/request-step";
import { TApprovalRequestStore, TLinkedRecord, TRequesterFilter, TRequestFilter } from "../services/dependencies";

const Q = TableName.ApprovalRequests;
const S = TableName.ApprovalRequestSteps;
const E = TableName.ApprovalRequestStepEligibleApprovers;
const D = TableName.ApprovalRequestApprovals;

const groupBy = <T>(rows: T[], key: (row: T) => string) =>
  rows.reduce<Record<string, T[]>>((acc, row) => {
    (acc[key(row)] ??= []).push(row);
    return acc;
  }, {});

const toModel = (row: TApprovalRequests, steps: TRequestStepRecord[]) =>
  ApprovalRequest.restore({
    id: row.id,
    projectId: row.projectId,
    organizationId: row.organizationId,
    policyId: row.policyId ?? null,
    requesterId: row.requesterId ?? null,
    machineIdentityId: row.machineIdentityId ?? null,
    requesterName: row.requesterName,
    requesterEmail: row.requesterEmail,
    type: row.type,
    status: row.status as ApprovalRequestStatus,
    justification: row.justification ?? null,
    currentStep: row.currentStep,
    requestData: row.requestData as TRequestPayloadEnvelope,
    expiresAt: row.expiresAt ?? null,
    scopeType: row.scopeType ?? null,
    scopeId: row.scopeId ?? null,
    autoApprovedAt: row.autoApprovedAt ?? null,
    autoApprovalEvidence: row.autoApprovalEvidence ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    steps
  });

const withSteps = async (knex: Knex, rows: TApprovalRequests[]): Promise<ApprovalRequest[]> => {
  if (!rows.length) return [];
  const steps = (await knex(S)
    .where(
      inList(
        knex,
        `${S}.requestId`,
        rows.map((row) => row.id),
        "uuid"
      )
    )
    .orderBy("stepNumber", "asc")) as TApprovalRequestSteps[];
  const stepIds = steps.map((step) => step.id);
  const [eligible, decisions] = stepIds.length
    ? await Promise.all([
        knex(E)
          .where(inList(knex, `${E}.stepId`, stepIds, "uuid"))
          .select("stepId", "userId", "groupId") as Promise<
          { stepId: string; userId: string | null; groupId: string | null }[]
        >,
        knex(D).where(inList(knex, `${D}.stepId`, stepIds, "uuid")) as Promise<TApprovalRequestApprovals[]>
      ])
    : [[], []];

  const eligibleByStep = groupBy(eligible, (row) => row.stepId);
  const decisionsByStep = groupBy(decisions, (row) => row.stepId);
  const stepsByRequest = groupBy(steps, (row) => row.requestId);

  return rows.map((row) =>
    toModel(
      row,
      (stepsByRequest[row.id] ?? []).map((step) => ({
        id: step.id,
        requestId: step.requestId,
        stepNumber: step.stepNumber,
        name: step.name ?? null,
        status: step.status as ApprovalRequestStepStatus,
        requiredApprovals: step.requiredApprovals,
        notifyApprovers: Boolean(step.notifyApprovers),
        startedAt: step.startedAt ?? null,
        completedAt: step.completedAt ?? null,
        approvers: (eligibleByStep[step.id] ?? []).map((approver): TApproverRecord =>
          Approver.fromColumns(approver).toJSON()
        ),
        approvals: (decisionsByStep[step.id] ?? []).map((decision) => ({
          id: decision.id,
          stepId: decision.stepId,
          approverUserId: decision.approverUserId,
          decision: decision.decision as ApprovalRequestApprovalDecision,
          comment: decision.comment ?? null,
          createdAt: decision.createdAt ?? null
        }))
      }))
    )
  );
};

const whereFilter = (query: Knex.QueryBuilder, filter: TRequestFilter) => {
  void query.where(`${Q}.type`, filter.type).where(`${Q}.projectId`, filter.projectId);
  if (filter.status) void query.where(`${Q}.status`, filter.status);
  if (filter.scopeType === null) {
    void query.whereNull(`${Q}.scopeType`);
  } else if (typeof filter.scopeType === "string") {
    void query.where(`${Q}.scopeType`, filter.scopeType);
    if (typeof filter.scopeId === "string") void query.where(`${Q}.scopeId`, filter.scopeId);
  }
  return query;
};

const requesterColumn = (requester: TRequesterFilter) =>
  requester.isMachineIdentity ? { machineIdentityId: requester.id } : { requesterId: requester.id };

const evidenceLinksRecord =
  ({ connectionId, subject, stableId, recordId }: Omit<TLinkedRecord, "policyId">) =>
  (qb: Knex.QueryBuilder) =>
    void qb
      .whereRaw(`"autoApprovalEvidence" -> 'inputs' @> ?::jsonb`, [
        JSON.stringify([{ connectionId, subject, stableId }])
      ])
      .orWhereRaw(`"autoApprovalEvidence" -> 'inputs' @> ?::jsonb`, [
        JSON.stringify([{ connectionId, subject, id: recordId }])
      ]);

const insertSteps = async (knex: Knex, record: TApprovalRequestRecord): Promise<void> => {
  if (!record.steps.length) return;
  await knex(S).insert(
    record.steps.map((step) => ({
      id: step.id,
      requestId: record.id,
      stepNumber: step.stepNumber,
      name: step.name,
      status: step.status,
      requiredApprovals: step.requiredApprovals,
      notifyApprovers: step.notifyApprovers,
      startedAt: step.startedAt,
      completedAt: step.completedAt
    }))
  );
  const eligible = record.steps.flatMap((step) =>
    step.approvers.map((approver) => ({ stepId: step.id, ...Approver.restore(approver).toColumns() }))
  );
  if (eligible.length) await knex(E).insert(eligible);
};

const reload = async (knex: Knex, id: string): Promise<ApprovalRequest | null> => {
  const row = (await knex(Q).where({ id }).first()) as TApprovalRequests | undefined;
  return row ? (await withSteps(knex, [row]))[0] : null;
};

export class ApprovalRequestStore implements TApprovalRequestStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<ApprovalRequest | null> {
    try {
      const knex = this.connection.reader(options);
      const row = (await knex(Q).where({ id }).first()) as TApprovalRequests | undefined;
      return row ? (await withSteps(knex, [row]))[0] : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval request" });
    }
  }

  async findByIdForUpdate(id: string): Promise<ApprovalRequest | null> {
    try {
      const knex = this.connection.writer();
      const row = (await knex(Q).where({ id }).forUpdate().first()) as TApprovalRequests | undefined;
      return row ? (await withSteps(knex, [row]))[0] : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval request for update" });
    }
  }

  async listIdsByPolicy(policyId: string): Promise<string[]> {
    try {
      const rows = (await this.connection.writer()(Q).where({ policyId }).select("id")) as { id: string }[];
      return rows.map((row) => row.id);
    } catch (error) {
      throw new DatabaseError({ error, name: "List approval request ids by policy" });
    }
  }

  async listPendingByPolicyForUpdate(policyId: string): Promise<ApprovalRequest[]> {
    try {
      const knex = this.connection.writer();
      const rows = (await knex(Q)
        .where({ policyId, status: ApprovalRequestStatus.Pending })
        .orderBy("id")
        .forUpdate()) as TApprovalRequests[];
      return await withSteps(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "List pending approval requests for update" });
    }
  }

  async deleteInScope({ type, scopeType, scopeId }: { type?: string; scopeType: string; scopeId: string }) {
    try {
      await this.connection
        .writer()(Q)
        .where({ scopeType, scopeId, ...(type !== undefined && { type }) })
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete approval requests in scope" });
    }
  }

  async listByIds(ids: string[], options?: TReadOptions): Promise<ApprovalRequest[]> {
    if (!ids.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(Q).whereIn("id", ids)) as TApprovalRequests[];
      return await withSteps(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "List approval requests by ids" });
    }
  }

  async list(filter: TRequestFilter, options?: TReadOptions): Promise<ApprovalRequest[]> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await whereFilter(knex(Q), filter).orderBy(`${Q}.createdAt`, "desc")) as TApprovalRequests[];
      return await withSteps(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "List approval requests" });
    }
  }

  async listPage(
    filter: TRequestFilter & { scopeType: string; scopeId: string },
    page: { offset?: number; limit?: number },
    options?: TReadOptions
  ): Promise<{ requests: ApprovalRequest[]; totalCount: number }> {
    try {
      const knex = this.connection.reader(options);
      const query = whereFilter(knex(Q), filter)
        .select(`${Q}.*`)
        .select(knex.raw("count(*) OVER() AS count"))
        .orderBy(`${Q}.createdAt`, "desc");
      if (page.offset) void query.offset(page.offset);
      if (page.limit) void query.limit(page.limit);
      const rows = (await query) as (TApprovalRequests & { count: string })[];
      return {
        requests: await withSteps(
          knex,
          rows.map(({ count: _count, ...row }) => row)
        ),
        totalCount: toCount(rows[0]?.count ?? 0)
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "List approval requests page" });
    }
  }

  async listPendingByRequester(
    filter: { type: string; projectId: string; requester: TRequesterFilter },
    options?: TReadOptions
  ): Promise<ApprovalRequest[]> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(Q).where({
        ...requesterColumn(filter.requester),
        type: filter.type,
        projectId: filter.projectId,
        status: ApprovalRequestStatus.Pending
      })) as TApprovalRequests[];
      return await withSteps(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "List pending approval requests by requester" });
    }
  }

  async create(request: ApprovalRequest): Promise<ApprovalRequest> {
    try {
      const knex = this.connection.writer();
      const record = request.toJSON();
      await knex(Q).insert({
        id: record.id,
        projectId: record.projectId,
        organizationId: record.organizationId,
        policyId: record.policyId,
        requesterId: record.requesterId,
        machineIdentityId: record.machineIdentityId,
        requesterName: record.requesterName,
        requesterEmail: record.requesterEmail,
        type: record.type,
        status: record.status,
        justification: record.justification,
        currentStep: record.currentStep,
        requestData: JSON.stringify(record.requestData),
        expiresAt: record.expiresAt,
        scopeType: record.scopeType,
        scopeId: record.scopeId,
        ...(record.autoApprovalEvidence ? { autoApprovalEvidence: JSON.stringify(record.autoApprovalEvidence) } : {}),
        ...(record.autoApprovedAt ? { autoApprovedAt: record.autoApprovedAt } : {})
      } as TApprovalRequestsInsert);
      await insertSteps(knex, record);
      return (await reload(knex, record.id))!;
    } catch (error) {
      throw new DatabaseError({ error, name: "Create approval request" });
    }
  }

  async save(request: ApprovalRequest): Promise<ApprovalRequest> {
    let updated: number;
    try {
      const knex = this.connection.writer();
      const record = request.toJSON();
      // A revisable review only writes its decision. Touching the row would bump updatedAt, which secret change
      // requests show and their reviews never changed.
      const reviewOnly = request.reviewMode === ApprovalReviewMode.Revisable && !request.rowChanged;
      updated = reviewOnly
        ? Number(
            Boolean(
              await knex(Q)
                .where({ id: record.id, status: request.persistedStatus as string })
                .first("id")
            )
          )
        : await knex(Q)
            .where({ id: record.id, status: request.persistedStatus as string })
            .update({
              status: record.status,
              currentStep: record.currentStep,
              ...(request.hasAutoApprovalChanged && {
                autoApprovedAt: record.autoApprovedAt,
                autoApprovalEvidence: record.autoApprovalEvidence ? JSON.stringify(record.autoApprovalEvidence) : null
              })
            } as Partial<TApprovalRequestsInsert>);
      if (updated && request.hasReplacedSteps) {
        // Eligible approvers and decisions cascade with the steps.
        await knex(S).where({ requestId: record.id }).delete();
        await insertSteps(knex, record);
        return (await reload(knex, record.id))!;
      }
      if (updated) {
        for (const step of record.steps) {
          // eslint-disable-next-line no-await-in-loop
          await knex(S)
            .where({ id: step.id })
            .update({ status: step.status, startedAt: step.startedAt, completedAt: step.completedAt });
        }
        const decisions = record.steps.flatMap((step) => step.approvals);
        if (decisions.length) {
          await knex(D)
            .insert(
              decisions.map((decision) => ({
                id: decision.id,
                stepId: decision.stepId,
                approverUserId: decision.approverUserId,
                decision: decision.decision,
                comment: decision.comment
              }))
            )
            .onConflict("id")
            .merge(["decision", "comment"]);
        }
        return (await reload(knex, record.id))!;
      }
    } catch (error) {
      throw new DatabaseError({ error, name: "Save approval request" });
    }
    throw new StateConflictError({ message: "Request is not pending" });
  }

  async closeOpenByPolicy(policyId: string): Promise<void> {
    try {
      await this.connection
        .writer()(Q)
        .where({ policyId, status: ApprovalRequestStatus.Open })
        .update({ status: ApprovalRequestStatus.Closed });
    } catch (error) {
      throw new DatabaseError({ error, name: "Close open approval requests" });
    }
  }

  async closePending(
    filter: { ids?: string[]; policyId?: string; type?: string; scopeType?: string; scopeId?: string },
    status: ApprovalRequestStatus.Cancelled | ApprovalRequestStatus.Expired
  ): Promise<ApprovalRequest[]> {
    if (filter.ids && !filter.ids.length) return [];
    try {
      const knex = this.connection.writer();
      const query = knex(Q).where({ status: ApprovalRequestStatus.Pending });
      if (filter.ids) void query.whereIn("id", filter.ids);
      if (filter.policyId) void query.where({ policyId: filter.policyId });
      if (filter.type) void query.where({ type: filter.type });
      if (filter.scopeType) void query.where({ scopeType: filter.scopeType });
      if (filter.scopeId) void query.where({ scopeId: filter.scopeId });
      const rows = (await query.update({ status }).returning("*")) as TApprovalRequests[];
      return await withSteps(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "Close pending approval requests" });
    }
  }

  async closeOverdue(limit: number): Promise<ApprovalRequest[]> {
    try {
      const knex = this.connection.writer();
      const rows = (await knex(Q)
        .whereIn(
          "id",
          knex(Q)
            .select("id")
            .where("status", ApprovalRequestStatus.Pending)
            .whereNotNull("expiresAt")
            .where("expiresAt", "<", new Date())
            .limit(limit)
        )
        .where("status", ApprovalRequestStatus.Pending)
        .update({ status: ApprovalRequestStatus.Expired })
        .returning("*")) as TApprovalRequests[];
      return await withSteps(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "Expire overdue approval requests" });
    }
  }

  async hasApprovedRequestLinkingRecord(
    { policyId, ...record }: TLinkedRecord,
    options?: TReadOptions
  ): Promise<boolean> {
    try {
      const row = await this.connection
        .reader(options)(Q)
        .where({ policyId, status: ApprovalRequestStatus.Approved })
        .where(evidenceLinksRecord(record))
        .first("id");
      return Boolean(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Check approved request linking record" });
    }
  }

  async hasAutoApprovedRequestLinkingRecord(
    { policyId, ...record }: TLinkedRecord,
    options?: TReadOptions
  ): Promise<boolean> {
    try {
      const row = await this.connection
        .reader(options)(Q)
        .where({ policyId })
        .whereNotNull("autoApprovedAt")
        .where(evidenceLinksRecord(record))
        .first("id");
      return Boolean(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Check auto-approved request linking record" });
    }
  }
}
