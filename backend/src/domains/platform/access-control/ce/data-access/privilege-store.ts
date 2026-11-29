import { Knex } from "knex";

import { TableName, TAdditionalPrivileges } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols } from "@app/lib/knex";
import { ApprovalPolicyType, ApprovalRequestGrantStatus } from "@app/services/approval-policy/approval-policy-enums";

import { Privilege } from "../models/privilege";
import { TActorPrivilegeScope, TPrivilegeApprovalStatus, TPrivilegeStore } from "../services/dependencies";

// The packed rules go in as JSON text: the driver would send a JS array as a Postgres array literal.
const writable = (privilege: Privilege) => {
  const { createdAt: _createdAt, updatedAt: _updatedAt, ...row } = privilege.toJSON();
  return { ...row, permissions: JSON.stringify(row.permissions ?? []) };
};

const actorColumn = (scope: TActorPrivilegeScope) =>
  scope.actor.type === ActorType.IDENTITY ? "actorIdentityId" : "actorUserId";

// A user's or identity's own privileges in a project: folder grants (folderId set) are not theirs to manage here.
const ofActor = (knex: Knex, scope: TActorPrivilegeScope, includeFolderGrants = false) => {
  const query = knex<TAdditionalPrivileges>(TableName.AdditionalPrivilege)
    .where(`${TableName.AdditionalPrivilege}.projectId`, scope.projectId)
    .where(`${TableName.AdditionalPrivilege}.${actorColumn(scope)}`, scope.actor.id);
  return includeFolderGrants ? query : query.whereNull(`${TableName.AdditionalPrivilege}.folderId`);
};

// Writes and reads of one actor's additional privileges (additional_privileges). The grant hot path reads them
// through GrantStore. Declared exception: deletes revoke the approval grant behind the privilege and the approval
// listing reads approval tables, until Approvals owns both.
export class PrivilegeStore implements TPrivilegeStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<Privilege | null> {
    try {
      const row = await this.connection
        .reader(options)<TAdditionalPrivileges>(TableName.AdditionalPrivilege)
        .where({ id })
        .first();
      return row ? Privilege.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindPrivilegeById" });
    }
  }

  async findByNameInProject(
    { projectId, name }: { projectId: string; name: string },
    options?: TReadOptions
  ): Promise<Privilege | null> {
    try {
      const row = await this.connection
        .reader(options)<TAdditionalPrivileges>(TableName.AdditionalPrivilege)
        .where({ projectId, name })
        .first();
      return row ? Privilege.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindPrivilegeByNameInProject" });
    }
  }

  async findForActor(
    input: TActorPrivilegeScope & ({ id: string } | { name: string }) & { includeFolderGrants?: boolean },
    options?: TReadOptions
  ): Promise<Privilege | null> {
    try {
      const query = ofActor(this.connection.reader(options), input, input.includeFolderGrants);
      if ("id" in input) void query.where(`${TableName.AdditionalPrivilege}.id`, input.id);
      else void query.where(`${TableName.AdditionalPrivilege}.name`, input.name);
      const row = await query.first();
      return row ? Privilege.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindActorPrivilege" });
    }
  }

  async listForActor(scope: TActorPrivilegeScope, options?: TReadOptions): Promise<Privilege[]> {
    try {
      const rows = await ofActor(this.connection.reader(options), scope);
      return rows.map((row) => Privilege.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListActorPrivileges" });
    }
  }

  async listForActorWithApprovalStatus(
    scope: TActorPrivilegeScope,
    options?: TReadOptions
  ): Promise<{ privilege: Privilege; approval: TPrivilegeApprovalStatus }[]> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await ofActor(knex, scope)
        .leftJoin(
          TableName.ApprovalRequestGrants,
          `${TableName.AdditionalPrivilege}.grantId`,
          `${TableName.ApprovalRequestGrants}.id`
        )
        .leftJoin(TableName.ApprovalRequests, (join) => {
          join
            .on(`${TableName.ApprovalRequestGrants}.requestId`, `${TableName.ApprovalRequests}.id`)
            .andOnVal(`${TableName.ApprovalRequests}.type`, ApprovalPolicyType.SecretAccess);
        })
        .select(selectAllTableCols(TableName.AdditionalPrivilege))
        .select(
          knex.ref("id").withSchema(TableName.ApprovalRequests).as("approvalRequestId"),
          knex.ref("policyId").withSchema(TableName.ApprovalRequests).as("approvalPolicyId")
        )) as (TAdditionalPrivileges & { approvalRequestId?: string | null; approvalPolicyId?: string | null })[];

      const policyIds = [...new Set(rows.map((row) => row.approvalPolicyId).filter(Boolean))] as string[];
      const approversByPolicyId = new Map<string, string[]>();
      if (policyIds.length) {
        const approverRows = (await knex(TableName.ApprovalPolicySteps)
          .whereIn(`${TableName.ApprovalPolicySteps}.policyId`, policyIds)
          .join(
            TableName.ApprovalPolicyStepApprovers,
            `${TableName.ApprovalPolicySteps}.id`,
            `${TableName.ApprovalPolicyStepApprovers}.policyStepId`
          )
          .leftJoin(
            TableName.UserGroupMembership,
            `${TableName.ApprovalPolicyStepApprovers}.groupId`,
            `${TableName.UserGroupMembership}.groupId`
          )
          .select(
            knex.ref("policyId").withSchema(TableName.ApprovalPolicySteps),
            knex.ref("userId").withSchema(TableName.ApprovalPolicyStepApprovers).as("approverUserId"),
            knex.ref("userId").withSchema(TableName.UserGroupMembership).as("groupMemberUserId")
          )) as { policyId: string; approverUserId?: string | null; groupMemberUserId?: string | null }[];
        for (const row of approverRows) {
          const userId = row.approverUserId || row.groupMemberUserId;
          if (userId) {
            const approvers = approversByPolicyId.get(row.policyId) ?? [];
            if (!approvers.includes(userId)) approvers.push(userId);
            approversByPolicyId.set(row.policyId, approvers);
          }
        }
      }

      return rows.map(({ approvalRequestId, approvalPolicyId, ...row }) => ({
        privilege: Privilege.restore(row),
        approval: {
          isLinkedToAccessApproval: Boolean(approvalRequestId),
          accessApprovalRequestId: approvalRequestId ?? null,
          policyApproverUserIds: approvalPolicyId ? (approversByPolicyId.get(approvalPolicyId) ?? []) : []
        }
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListActorPrivilegesWithApprovalStatus" });
    }
  }

  async isLinkedToAccessApproval(id: string, options?: TReadOptions): Promise<boolean> {
    try {
      const knex = this.connection.reader(options);
      const row = await knex(TableName.AdditionalPrivilege)
        .join(
          TableName.ApprovalRequestGrants,
          `${TableName.AdditionalPrivilege}.grantId`,
          `${TableName.ApprovalRequestGrants}.id`
        )
        .join(
          TableName.ApprovalRequests,
          `${TableName.ApprovalRequestGrants}.requestId`,
          `${TableName.ApprovalRequests}.id`
        )
        .where(`${TableName.AdditionalPrivilege}.id`, id)
        .where(`${TableName.ApprovalRequests}.type`, ApprovalPolicyType.SecretAccess)
        .first(knex.ref("id").withSchema(TableName.ApprovalRequests));
      return Boolean(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "IsPrivilegeLinkedToAccessApproval" });
    }
  }

  async insert(privilege: Privilege): Promise<Privilege> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.AdditionalPrivilege)
        .insert(writable(privilege))
        .returning("*")) as TAdditionalPrivileges[];
      return Privilege.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertPrivilege" });
    }
  }

  async save(privilege: Privilege): Promise<Privilege> {
    try {
      const { id, ...changes } = writable(privilege);
      const [row] = (await this.connection
        .writer()(TableName.AdditionalPrivilege)
        .where({ id })
        .update(changes)
        .returning("*")) as TAdditionalPrivileges[];
      return Privilege.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "SavePrivilege" });
    }
  }

  async deleteById(id: string): Promise<Privilege | null> {
    try {
      const knex = this.connection.writer();
      const [row] = (await knex(TableName.AdditionalPrivilege).where({ id }).delete().returning("*")) as
        | TAdditionalPrivileges[]
        | [];
      if (!row) return null;
      if (row.grantId) {
        await knex(TableName.ApprovalRequestGrants)
          .where({ id: row.grantId, status: ApprovalRequestGrantStatus.Active })
          .update({ status: ApprovalRequestGrantStatus.Revoked, revokedAt: new Date() });
      }
      return Privilege.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "DeletePrivilege" });
    }
  }
}
