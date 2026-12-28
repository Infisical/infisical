import { Knex } from "knex";

import { TDbClient } from "@app/db";
import {
  AccessScope,
  RESOURCE_SCOPE,
  ResourceType,
  TableName,
  TAgentVaultPersonalValueReferences,
  TAgentVaultPersonalValues,
  TAgentVaultServices
} from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { ormify } from "@app/lib/knex";

import { liveAgentVaultGrantRoles } from "../agent-vault-grant/agent-vault-grant-fns";
import {
  addOauthRequiredScopes,
  compareAndSwapOauthTokens,
  TOauthTokenColumns
} from "../agent-vault-oauth/agent-vault-oauth-token-dal-fns";
import {
  AGENT_VAULT_ROLES_REACHING_EVERY_BUNDLE,
  AgentVaultVariableReferenceField
} from "../agent-vault/agent-vault-enums";
import { TAgentVaultOwner, whereOwner } from "../agent-vault/agent-vault-owner-fns";

export type TAgentVaultPersonalValueDALFactory = ReturnType<typeof agentVaultPersonalValueDALFactory>;
export type TAgentVaultPersonalValueReferenceDALFactory = ReturnType<typeof agentVaultPersonalValueReferenceDALFactory>;

export type TAgentVaultPersonalValueServiceRow = {
  serviceId: string;
  serviceName: string;
  hostPattern: string | null;
  credentialType: string;
  memberProvidedFields: string[];
  // Null when the service was read on its own rather than through a bundle.
  accessBundleId: string | null;
  accessBundleName: string | null;
};

export type TAgentVaultPersonalValueSummaryRow = Pick<
  TAgentVaultPersonalValues,
  "id" | "serviceId" | "field" | "updatedAt" | "oauthConfig"
>;

// A member's OAuth tokens with where the service sends them, read on the primary for a refresh or a scope report.
export type TAgentVaultPersonalOauthRow = Pick<TAgentVaultPersonalValues, "id" | "encryptedValue" | "oauthConfig"> &
  Pick<TAgentVaultServices, "hostPattern" | "config">;

const OAUTH_TOKEN_COLUMNS: TOauthTokenColumns = {
  table: TableName.AgentVaultPersonalValue,
  secretColumn: "encryptedValue",
  configColumn: "oauthConfig"
};

export type TAgentVaultPersonalValueReferenceWithKey = TAgentVaultPersonalValueReferences & { key: string };

const table = TableName.AgentVaultPersonalValue;

export const agentVaultPersonalValueDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.AgentVaultPersonalValue);

  /**
   * Every service in these bundles that leaves a field to each member, once per bundle it is in, then once with no
   * bundle each of `grantedServiceIds` that none of those rows holds. `null` bundle ids means every bundle in the
   * project, or with `serviceId`, that one service once, with no bundle. Reads the primary even without a tx, so a
   * service changed a moment ago is listed as it is now.
   */
  const findServicesNeedingValues = async (
    {
      projectId,
      accessBundleIds,
      grantedServiceIds = [],
      serviceId,
      includeUnlinked
    }: {
      projectId: string;
      accessBundleIds: string[] | null;
      grantedServiceIds?: string[];
      serviceId?: string;
      includeUnlinked?: boolean;
    },
    tx?: Knex
  ): Promise<TAgentVaultPersonalValueServiceRow[]> => {
    if (accessBundleIds?.length === 0 && !grantedServiceIds.length) return [];
    try {
      // One service on its own, whatever bundles it is in: what its personal values routes return.
      if (serviceId && !accessBundleIds) {
        return (await (tx || db)(TableName.AgentVaultService)
          .where({ id: serviceId, projectId })
          .whereNull("sessionId")
          .whereNotNull("memberProvidedFields")
          .select(
            db.ref("id").as("serviceId"),
            db.ref("name").as("serviceName"),
            "hostPattern",
            "credentialType",
            "memberProvidedFields",
            db.raw("NULL::uuid AS ??", ["accessBundleId"]),
            db.raw("NULL::text AS ??", ["accessBundleName"])
          )) as TAgentVaultPersonalValueServiceRow[];
      }
      // One row per bundle the service is in, since setup is reported per bundle.
      const query = (tx || db)(TableName.AgentVaultService)
        .join(
          TableName.AgentVaultAccessBundleService,
          `${TableName.AgentVaultAccessBundleService}.serviceId`,
          `${TableName.AgentVaultService}.id`
        )
        .join(
          TableName.AgentVaultAccessBundle,
          `${TableName.AgentVaultAccessBundleService}.accessBundleId`,
          `${TableName.AgentVaultAccessBundle}.id`
        )
        .where(`${TableName.AgentVaultAccessBundle}.projectId`, projectId)
        .whereNotNull(`${TableName.AgentVaultService}.memberProvidedFields`);

      if (accessBundleIds) void query.whereIn(`${TableName.AgentVaultAccessBundle}.id`, accessBundleIds);
      if (serviceId) void query.where(`${TableName.AgentVaultService}.id`, serviceId);

      const linked = (await query
        .select(
          db.ref("id").withSchema(TableName.AgentVaultService).as("serviceId"),
          db.ref("name").withSchema(TableName.AgentVaultService).as("serviceName"),
          db.ref("hostPattern").withSchema(TableName.AgentVaultService),
          db.ref("credentialType").withSchema(TableName.AgentVaultService),
          db.ref("memberProvidedFields").withSchema(TableName.AgentVaultService),
          db.ref("id").withSchema(TableName.AgentVaultAccessBundle).as("accessBundleId"),
          db.ref("name").withSchema(TableName.AgentVaultAccessBundle).as("accessBundleName")
        )
        .orderBy([
          { column: "accessBundleName", order: "asc" },
          { column: "serviceName", order: "asc" }
        ])) as TAgentVaultPersonalValueServiceRow[];
      if (accessBundleIds) {
        const linkedIds = new Set(linked.map((row) => row.serviceId));
        const directIds = grantedServiceIds.filter((id) => !linkedIds.has(id) && (!serviceId || id === serviceId));
        if (!directIds.length) return linked;
        const direct = (await (tx || db)(TableName.AgentVaultService)
          .where({ projectId })
          .whereIn("id", directIds)
          .whereNull("sessionId")
          .whereNotNull("memberProvidedFields")
          .select(
            db.ref("id").as("serviceId"),
            db.ref("name").as("serviceName"),
            "hostPattern",
            "credentialType",
            "memberProvidedFields",
            db.raw("NULL::uuid AS ??", ["accessBundleId"]),
            db.raw("NULL::text AS ??", ["accessBundleName"])
          )
          .orderBy("name", "asc")) as unknown as TAgentVaultPersonalValueServiceRow[];
        return [...linked, ...direct];
      }
      // Only a caller who reaches every service (an admin) sees one that no bundle holds yet, so they can set it up early.
      if (!includeUnlinked) return linked;
      const unlinked = (await (tx || db)(TableName.AgentVaultService)
        .where({ projectId })
        .whereNull("sessionId")
        .whereNotNull("memberProvidedFields")
        .whereNotExists((sub) => {
          void sub
            .select(db.raw("1"))
            .from(TableName.AgentVaultAccessBundleService)
            .whereRaw("?? = ??", [
              `${TableName.AgentVaultAccessBundleService}.serviceId`,
              `${TableName.AgentVaultService}.id`
            ]);
        })
        .modify((q) => {
          if (serviceId) void q.where({ id: serviceId });
        })
        .select(
          db.ref("id").as("serviceId"),
          db.ref("name").as("serviceName"),
          "hostPattern",
          "credentialType",
          "memberProvidedFields",
          db.raw("NULL::uuid AS ??", ["accessBundleId"]),
          db.raw("NULL::text AS ??", ["accessBundleName"])
        )
        .orderBy("name", "asc")) as TAgentVaultPersonalValueServiceRow[];
      return [...linked, ...unlinked];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault services needing personal values" });
    }
  };

  // Reads the primary even without a tx, so a value saved a moment ago shows as set.
  const findForOwner = async (
    { serviceIds, owner }: { serviceIds: string[]; owner: TAgentVaultOwner },
    tx?: Knex
  ): Promise<TAgentVaultPersonalValueSummaryRow[]> => {
    if (!serviceIds.length) return [];
    try {
      return (await whereOwner((tx || db)(table).whereIn(`${table}.serviceId`, serviceIds), table, owner).select(
        `${table}.id`,
        `${table}.serviceId`,
        `${table}.field`,
        `${table}.updatedAt`,
        `${table}.oauthConfig`
      )) as TAgentVaultPersonalValueSummaryRow[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault personal values" });
    }
  };

  const lockForOwnerAndService = async (
    { serviceId, owner }: { serviceId: string; owner: TAgentVaultOwner },
    tx: Knex
  ): Promise<TAgentVaultPersonalValues[]> => {
    try {
      return (await whereOwner(tx(table).where(`${table}.serviceId`, serviceId), table, owner)
        .orderBy(`${table}.id`)
        .forUpdate()
        .select(`${table}.*`)) as TAgentVaultPersonalValues[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock agent vault personal values" });
    }
  };

  // The hot path, on a replica. A value saved within the replica's lag reads as not set for one poll.
  const findForResolve = async ({
    serviceIds,
    owner
  }: {
    serviceIds: string[];
    owner: TAgentVaultOwner;
  }): Promise<Pick<TAgentVaultPersonalValues, "serviceId" | "field" | "encryptedValue" | "oauthConfig">[]> => {
    if (!serviceIds.length) return [];
    try {
      return (await whereOwner(db.replicaNode()(table).whereIn(`${table}.serviceId`, serviceIds), table, owner).select(
        `${table}.serviceId`,
        `${table}.field`,
        `${table}.encryptedValue`,
        `${table}.oauthConfig`
      )) as Pick<TAgentVaultPersonalValues, "serviceId" | "field" | "encryptedValue" | "oauthConfig">[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault personal values for resolve" });
    }
  };

  /**
   * Clears what actors saved for services they no longer reach: through no grant, direct or through a group they are
   * in that still holds a live role in the project, on the service itself or on any bundle the service is in now. So
   * being given the service again starts from nothing. The services are
   * those of `accessBundleId`, or `serviceIds`, or every service in the project. The actors are the ones named, or with
   * `everyActor` anyone who saved a value for those services. An admin reaches every service without a grant, so one
   * who is still a project admin, directly or through a group, keeps everything. Call it after the revoke, removal,
   * demotion or unlink has been written in `tx`, so the checks see what it left.
   */
  const deleteForActorsWithoutGrant = async (
    {
      projectId,
      accessBundleId,
      serviceIds,
      userIds = [],
      identityIds = [],
      everyActor = false
    }: {
      projectId: string;
      accessBundleId?: string;
      serviceIds?: string[];
      userIds?: string[];
      identityIds?: string[];
      everyActor?: boolean;
    },
    tx: Knex
  ) => {
    if (!everyActor && !userIds.length && !identityIds.length) return 0;
    if (serviceIds?.length === 0) return 0;
    try {
      // A group's grants count only while the group holds a live role in the project, as reach counts them.
      const groupsWithLiveRole = () =>
        tx(TableName.Membership)
          .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
          .where(`${TableName.Membership}.scope`, AccessScope.Project)
          .where(`${TableName.Membership}.scopeProjectId`, projectId)
          .where(`${TableName.Membership}.isActive`, true)
          .whereNotNull(`${TableName.Membership}.actorGroupId`)
          .where((live) => {
            void live
              .where(`${TableName.MembershipRole}.isTemporary`, false)
              .orWhere(`${TableName.MembershipRole}.temporaryAccessEndTime`, ">", tx.fn.now());
          })
          .select(`${TableName.Membership}.actorGroupId`);
      // The value's owner holds the grant, directly or through a group they are in.
      const heldByValueOwner = (holder: Knex.QueryBuilder) => {
        void holder
          .whereRaw(`??.?? = ??.??`, [TableName.Membership, "actorUserId", table, "userId"])
          .orWhereRaw(`??.?? = ??.??`, [TableName.Membership, "actorIdentityId", table, "identityId"])
          .orWhereIn(
            `${TableName.Membership}.actorGroupId`,
            tx(TableName.UserGroupMembership)
              .whereRaw(`??.?? = ??.??`, [TableName.UserGroupMembership, "userId", table, "userId"])
              .whereIn(`${TableName.UserGroupMembership}.groupId`, groupsWithLiveRole())
              .select("groupId")
          )
          .orWhereIn(
            `${TableName.Membership}.actorGroupId`,
            tx(TableName.IdentityGroupMembership)
              .whereRaw(`??.?? = ??.??`, [TableName.IdentityGroupMembership, "identityId", table, "identityId"])
              .whereIn(`${TableName.IdentityGroupMembership}.groupId`, groupsWithLiveRole())
              .select("groupId")
          );
      };
      const services = tx(TableName.AgentVaultService)
        .where(`${TableName.AgentVaultService}.projectId`, projectId)
        .whereRaw(`??.?? = ??.??`, [TableName.AgentVaultService, "id", table, "serviceId"])
        .whereNotExists((grant) => {
          void grant
            .from(TableName.Membership)
            .join(TableName.AgentVaultAccessBundleService, function joinBundleService() {
              this.on(
                tx.raw(`??.??::text = ??.??`, [
                  TableName.AgentVaultAccessBundleService,
                  "accessBundleId",
                  TableName.Membership,
                  "scopeResourceId"
                ])
              );
            })
            .whereRaw(`??.?? = ??.??`, [
              TableName.AgentVaultAccessBundleService,
              "serviceId",
              TableName.AgentVaultService,
              "id"
            ])
            .where(`${TableName.Membership}.scope`, RESOURCE_SCOPE)
            .where(`${TableName.Membership}.scopeProjectId`, projectId)
            .where(`${TableName.Membership}.scopeResourceType`, ResourceType.AgentVaultAccessBundle)
            .where(`${TableName.Membership}.isActive`, true)
            .whereExists(liveAgentVaultGrantRoles(tx))
            .where(heldByValueOwner)
            .select(tx.raw("1"));
        })
        .whereNotExists((grant) => {
          void grant
            .from(TableName.Membership)
            .where(`${TableName.Membership}.scope`, RESOURCE_SCOPE)
            .where(`${TableName.Membership}.scopeProjectId`, projectId)
            .where(`${TableName.Membership}.scopeResourceType`, ResourceType.AgentVaultService)
            .where(`${TableName.Membership}.isActive`, true)
            .whereExists(liveAgentVaultGrantRoles(tx))
            .whereRaw(`??.?? = ??.??::text`, [
              TableName.Membership,
              "scopeResourceId",
              TableName.AgentVaultService,
              "id"
            ])
            .where(heldByValueOwner)
            .select(tx.raw("1"));
        })
        .select(tx.raw("1"));
      if (accessBundleId) {
        void services.whereIn(
          `${TableName.AgentVaultService}.id`,
          tx(TableName.AgentVaultAccessBundleService).where({ accessBundleId }).select("serviceId")
        );
      }
      if (serviceIds) void services.whereIn(`${TableName.AgentVaultService}.id`, serviceIds);

      const values = tx(table);
      if (!everyActor) {
        void values.where((actor) => {
          if (userIds.length) void actor.whereIn(`${table}.userId`, userIds);
          if (identityIds.length) void actor.orWhereIn(`${table}.identityId`, identityIds);
        });
      }
      return await values
        .whereExists(services)
        .whereNotExists((admin) => {
          void admin
            .from(TableName.Membership)
            .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
            .where(`${TableName.Membership}.scope`, AccessScope.Project)
            .where(`${TableName.Membership}.scopeProjectId`, projectId)
            .where(`${TableName.Membership}.isActive`, true)
            .whereIn(`${TableName.MembershipRole}.role`, AGENT_VAULT_ROLES_REACHING_EVERY_BUNDLE)
            .where((live) => {
              void live
                .where(`${TableName.MembershipRole}.isTemporary`, false)
                .orWhere(`${TableName.MembershipRole}.temporaryAccessEndTime`, ">", tx.fn.now());
            })
            .where(heldByValueOwner)
            .select(tx.raw("1"));
        })
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete agent vault personal values without a grant" });
    }
  };

  /**
   * The owner's grants on these bundles and these services, direct or through a group they are in, taken FOR SHARE. A
   * revoke deletes these rows in its own transaction, so this waits for one in flight and then sees the rows gone.
   */
  const lockGrantsForOwner = async (
    {
      projectId,
      accessBundleIds,
      serviceIds = [],
      owner
    }: { projectId: string; accessBundleIds: string[]; serviceIds?: string[]; owner: TAgentVaultOwner },
    tx: Knex
  ): Promise<{ id: string }[]> => {
    if (!accessBundleIds.length && !serviceIds.length) return [];
    try {
      return (await tx(TableName.Membership)
        .where(`${TableName.Membership}.scope`, RESOURCE_SCOPE)
        .where(`${TableName.Membership}.scopeProjectId`, projectId)
        .where(`${TableName.Membership}.isActive`, true)
        .whereExists(liveAgentVaultGrantRoles(tx))
        .where((resource) => {
          void resource
            .where((bundle) => {
              void bundle
                .where(`${TableName.Membership}.scopeResourceType`, ResourceType.AgentVaultAccessBundle)
                .whereIn(`${TableName.Membership}.scopeResourceId`, accessBundleIds);
            })
            .orWhere((service) => {
              void service
                .where(`${TableName.Membership}.scopeResourceType`, ResourceType.AgentVaultService)
                .whereIn(`${TableName.Membership}.scopeResourceId`, serviceIds);
            });
        })
        .where((holder) => {
          void holder
            .where(
              owner.userId ? `${TableName.Membership}.actorUserId` : `${TableName.Membership}.actorIdentityId`,
              (owner.userId ?? owner.identityId) as string
            )
            .orWhereIn(`${TableName.Membership}.actorGroupId`, function ownerGroups() {
              if (owner.userId) {
                void this.select("groupId").from(TableName.UserGroupMembership).where({ userId: owner.userId });
              } else {
                void this.select("groupId")
                  .from(TableName.IdentityGroupMembership)
                  .where({ identityId: owner.identityId as string });
              }
            });
        })
        .forShare()
        .select(`${TableName.Membership}.id`)) as { id: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock agent vault access bundle grants for owner" });
    }
  };

  /**
   * The owner's live roles that reach every bundle, direct or through a group they are in, taken FOR SHARE with their
   * membership rows. A demotion or a removal deletes these rows in its own transaction, so this waits for one in flight
   * and then sees the rows gone.
   */
  const lockRolesReachingEveryBundleForOwner = async (
    { projectId, owner }: { projectId: string; owner: TAgentVaultOwner },
    tx: Knex
  ): Promise<{ id: string }[]> => {
    try {
      return (await tx(TableName.Membership)
        .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
        .where(`${TableName.Membership}.scope`, AccessScope.Project)
        .where(`${TableName.Membership}.scopeProjectId`, projectId)
        .where(`${TableName.Membership}.isActive`, true)
        .whereIn(`${TableName.MembershipRole}.role`, AGENT_VAULT_ROLES_REACHING_EVERY_BUNDLE)
        .where((live) => {
          void live
            .where(`${TableName.MembershipRole}.isTemporary`, false)
            .orWhere(`${TableName.MembershipRole}.temporaryAccessEndTime`, ">", tx.fn.now());
        })
        .where((holder) => {
          void holder
            .where(
              owner.userId ? `${TableName.Membership}.actorUserId` : `${TableName.Membership}.actorIdentityId`,
              (owner.userId ?? owner.identityId) as string
            )
            .orWhereIn(`${TableName.Membership}.actorGroupId`, function ownerGroups() {
              if (owner.userId) {
                void this.select("groupId").from(TableName.UserGroupMembership).where({ userId: owner.userId });
              } else {
                void this.select("groupId")
                  .from(TableName.IdentityGroupMembership)
                  .where({ identityId: owner.identityId as string });
              }
            });
        })
        .forShare()
        .select(`${TableName.MembershipRole}.id`)) as { id: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock agent vault admin roles for owner" });
    }
  };

  // Sorted like `findProjectIdsWithValues`. The list binds as one parameter (Postgres caps a query at 65,535 binds).
  const findProjectIdsWithAnyValues = async (projectIds: string[], tx: Knex): Promise<string[]> => {
    if (!projectIds.length) return [];
    try {
      const rows = (await tx(table)
        .join(TableName.AgentVaultService, `${table}.serviceId`, `${TableName.AgentVaultService}.id`)
        .whereRaw(`?? = ANY(?)`, [`${TableName.AgentVaultService}.projectId`, projectIds])
        .distinct(`${TableName.AgentVaultService}.projectId`)) as { projectId: string }[];
      return rows.map((row) => row.projectId).sort();
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault projects with any personal values" });
    }
  };

  // The projects among `projectIds` where any of these actors saved a value, sorted so callers that clear each one
  // take the per-project advisory locks in one order.
  const findProjectIdsWithValues = async (
    { projectIds, userIds, identityIds }: { projectIds: string[]; userIds: string[]; identityIds: string[] },
    tx: Knex
  ): Promise<string[]> => {
    if (!projectIds.length || (!userIds.length && !identityIds.length)) return [];
    try {
      const rows = (await tx(table)
        .join(TableName.AgentVaultService, `${table}.serviceId`, `${TableName.AgentVaultService}.id`)
        .whereRaw(`?? = ANY(?)`, [`${TableName.AgentVaultService}.projectId`, projectIds])
        .where((actor) => {
          if (userIds.length) void actor.whereIn(`${table}.userId`, userIds);
          if (identityIds.length) void actor.orWhereIn(`${table}.identityId`, identityIds);
        })
        .distinct(`${TableName.AgentVaultService}.projectId`)) as { projectId: string }[];
      return rows.map((row) => row.projectId).sort();
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault projects with personal values" });
    }
  };

  // Finds the orgs' projects in the query (pending deletion included): a large org's ids would pass the bind limit.
  const findProjectIdsWithValuesInOrgs = async (
    { orgIds, userIds, identityIds }: { orgIds: string[]; userIds: string[]; identityIds: string[] },
    tx: Knex
  ): Promise<string[]> => {
    if (!orgIds.length || (!userIds.length && !identityIds.length)) return [];
    try {
      const rows = (await tx(table)
        .join(TableName.AgentVaultService, `${table}.serviceId`, `${TableName.AgentVaultService}.id`)
        .whereIn(
          `${TableName.AgentVaultService}.projectId`,
          tx(TableName.Project).whereRaw(`?? = ANY(?::uuid[])`, ["orgId", orgIds]).select("id")
        )
        .where((actor) => {
          if (userIds.length) void actor.whereIn(`${table}.userId`, userIds);
          if (identityIds.length) void actor.orWhereIn(`${table}.identityId`, identityIds);
        })
        .distinct(`${TableName.AgentVaultService}.projectId`)) as { projectId: string }[];
      return rows.map((row) => row.projectId).sort();
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault projects with personal values in orgs" });
    }
  };

  // Every member's values for the service, except those for the fields still left to members.
  const deleteForServiceExceptFields = async (
    { serviceId, keepFields }: { serviceId: string; keepFields: string[] },
    tx: Knex
  ) => {
    try {
      return await tx(table).where(`${table}.serviceId`, serviceId).whereNotIn(`${table}.field`, keepFields).delete();
    } catch (error) {
      throw new DatabaseError({
        error,
        name: "Delete agent vault personal values for fields no longer member-provided"
      });
    }
  };

  // The primary, so a refresh never starts from tokens older than the last committed one.
  const findOauthForOwner = async (
    { serviceId, owner }: { serviceId: string; owner: TAgentVaultOwner },
    tx?: Knex
  ): Promise<TAgentVaultPersonalOauthRow | undefined> => {
    try {
      return (await whereOwner(
        (tx || db)(table)
          .join(TableName.AgentVaultService, `${TableName.AgentVaultService}.id`, `${table}.serviceId`)
          .where(`${table}.serviceId`, serviceId)
          .where(`${table}.field`, AgentVaultVariableReferenceField.CredentialValue)
          .whereNotNull(`${table}.oauthConfig`),
        table,
        owner
      ).first(
        `${table}.id`,
        `${table}.encryptedValue`,
        `${table}.oauthConfig`,
        db.ref("hostPattern").withSchema(TableName.AgentVaultService),
        db.ref("config").withSchema(TableName.AgentVaultService)
      )) as TAgentVaultPersonalOauthRow | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault personal OAuth value" });
    }
  };

  // See compareAndSwapOauthTokens. A reconnect replaces the row, so a refresh racing one finds its id gone and loses.
  const compareAndSwapOauth = async (
    {
      id,
      expectedEncryptedValue,
      encryptedValue,
      oauthConfigPatch,
      keepAdditionalScopesStatus
    }: {
      id: string;
      expectedEncryptedValue: Buffer;
      encryptedValue?: Buffer;
      oauthConfigPatch: Record<string, unknown>;
      keepAdditionalScopesStatus?: boolean;
    },
    tx?: Knex
  ) => {
    try {
      return await compareAndSwapOauthTokens<Pick<TAgentVaultPersonalValues, "id" | "oauthConfig">>(
        db,
        OAUTH_TOKEN_COLUMNS,
        {
          where: { id },
          expectedSecret: expectedEncryptedValue,
          secret: encryptedValue,
          configPatch: oauthConfigPatch,
          keepAdditionalScopesStatus,
          returning: ["id", "oauthConfig"]
        },
        tx
      );
    } catch (error) {
      throw new DatabaseError({ error, name: "Update agent vault personal OAuth value" });
    }
  };

  // See addOauthRequiredScopes.
  const addRequiredScopes = async (
    {
      id,
      expectedEncryptedValue,
      rejectedTokenHash,
      requiredScopes
    }: { id: string; expectedEncryptedValue: Buffer; rejectedTokenHash: string; requiredScopes: string[] },
    tx?: Knex
  ) => {
    try {
      return await addOauthRequiredScopes<Pick<TAgentVaultPersonalValues, "id" | "oauthConfig">>(
        db,
        OAUTH_TOKEN_COLUMNS,
        {
          where: { id },
          expectedSecret: expectedEncryptedValue,
          rejectedTokenHash,
          requiredScopes,
          returning: ["id", "oauthConfig"]
        },
        tx
      );
    } catch (error) {
      throw new DatabaseError({ error, name: "Add agent vault personal OAuth required scopes" });
    }
  };

  return {
    ...orm,
    findOauthForOwner,
    compareAndSwapOauth,
    addRequiredScopes,
    deleteForServiceExceptFields,
    findServicesNeedingValues,
    findForOwner,
    lockForOwnerAndService,
    findForResolve,
    findProjectIdsWithValues,
    findProjectIdsWithValuesInOrgs,
    findProjectIdsWithAnyValues,
    deleteForActorsWithoutGrant,
    lockGrantsForOwner,
    lockRolesReachingEveryBundleForOwner
  };
};

export const agentVaultPersonalValueReferenceDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.AgentVaultPersonalValueReference);

  // The key comes from the variable, so a rename shows through without touching these rows. Reads the primary even
  // without a tx, so a value saved a moment ago lists the keys it uses.
  const findByPersonalValueIds = async (
    personalValueIds: string[],
    tx?: Knex
  ): Promise<TAgentVaultPersonalValueReferenceWithKey[]> => {
    if (!personalValueIds.length) return [];
    try {
      return (await (tx || db)(TableName.AgentVaultPersonalValueReference)
        .join(
          TableName.AgentVaultVariable,
          `${TableName.AgentVaultPersonalValueReference}.variableId`,
          `${TableName.AgentVaultVariable}.id`
        )
        .whereIn(`${TableName.AgentVaultPersonalValueReference}.personalValueId`, personalValueIds)
        .orderBy(`${TableName.AgentVaultVariable}.key`, "asc")
        .select(
          `${TableName.AgentVaultPersonalValueReference}.*`,
          db.ref("key").withSchema(TableName.AgentVaultVariable)
        )) as TAgentVaultPersonalValueReferenceWithKey[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault personal value references" });
    }
  };

  return { ...orm, findByPersonalValueIds };
};
