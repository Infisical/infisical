import { AccessScope, RESOURCE_SCOPE, TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseError } from "@app/lib/errors";
import { chunkArray } from "@app/lib/fn";
import { ApprovalRequestGrantStatus } from "@app/services/approval-policy/approval-policy-enums";

import { ActorRef } from "../models/actor-ref";
import { TMembershipScope } from "../models/membership";
import { TPrivilegeWriteStore } from "../services/dependencies";

// Writes additional_privileges. Declared exception: deleting one also revokes the approval grant behind it in
// approval_request_grants (the grantId FK only nulls itself), until Approvals consumes privilege removals.
export class PrivilegeWriteStore implements TPrivilegeWriteStore {
  constructor(private readonly connection: TStoreConnection) {}

  async deleteForActorInScope({ scope, actor }: { scope: TMembershipScope; actor: ActorRef }): Promise<number> {
    if (actor.isGroup || scope.scope === RESOURCE_SCOPE) return 0;
    try {
      const knex = this.connection.writer();
      const query = knex(TableName.AdditionalPrivilege).where(
        actor.type === ActorType.USER ? "actorUserId" : "actorIdentityId",
        actor.id
      );
      if (scope.scope === AccessScope.Project) void query.where("projectId", scope.projectId);
      else void query.where("orgId", scope.orgId).whereNull("projectId");
      const deleted = (await query.delete().returning(["id", "grantId"])) as { id: string; grantId?: string | null }[];
      await this.revokeGrants(deleted);
      return deleted.length;
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete actor privileges in scope" });
    }
  }

  async deleteForActorsInProjects({
    projectIds,
    userIds,
    identityIds
  }: {
    projectIds: string[];
    userIds: string[];
    identityIds: string[];
  }): Promise<number> {
    if (!projectIds.length || (!userIds.length && !identityIds.length)) return 0;
    try {
      const knex = this.connection.writer();
      let total = 0;
      for (const [column, ids] of [
        ["actorUserId", userIds],
        ["actorIdentityId", identityIds]
      ] as const) {
        if (ids.length) {
          // eslint-disable-next-line no-await-in-loop
          const deleted = (await knex(TableName.AdditionalPrivilege)
            .whereIn(column, ids)
            .whereIn("projectId", projectIds)
            .delete()
            .returning(["id", "grantId"])) as { id: string; grantId?: string | null }[];
          // eslint-disable-next-line no-await-in-loop
          await this.revokeGrants(deleted);
          total += deleted.length;
        }
      }
      return total;
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete actor privileges in projects" });
    }
  }

  private async revokeGrants(deleted: { grantId?: string | null }[]) {
    const knex = this.connection.writer();
    const grantIds = deleted.map((row) => row.grantId).filter((grantId): grantId is string => Boolean(grantId));
    for (const chunk of chunkArray(grantIds, 500)) {
      // eslint-disable-next-line no-await-in-loop
      await knex(TableName.ApprovalRequestGrants)
        .whereIn("id", chunk)
        .update({ status: ApprovalRequestGrantStatus.Revoked, revokedAt: new Date() });
    }
  }
}
