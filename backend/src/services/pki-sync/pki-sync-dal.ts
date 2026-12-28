import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { ProjectMembershipRole, RESOURCE_SCOPE, ResourceType, TableName, TPkiSyncs } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { buildFindFilter, ormify, prependTableNameToFindFilter, selectAllTableCols } from "@app/lib/knex";
import {
  applyProcessedPermissionRulesToQuery,
  type ProcessedPermissionRules
} from "@app/lib/knex/permission-filter-utils";

import { HEALTH_CHECK_COMMAND_OPTION_KEY, PkiSync, PkiSyncStatus } from "./pki-sync-enums";

export type TPkiSyncDALFactory = ReturnType<typeof pkiSyncDALFactory>;

type PkiSyncFindFilter = Parameters<typeof buildFindFilter<TPkiSyncs>>[0];

const basePkiSyncQuery = ({ filter, db, tx }: { db: TDbClient; filter?: PkiSyncFindFilter; tx?: Knex }) => {
  const query = (tx || db.replicaNode())(TableName.PkiSync)
    .leftJoin(TableName.AppConnection, `${TableName.PkiSync}.connectionId`, `${TableName.AppConnection}.id`)
    .leftJoin(TableName.PkiApplication, `${TableName.PkiSync}.applicationId`, `${TableName.PkiApplication}.id`)
    .select(selectAllTableCols(TableName.PkiSync))
    .select(
      // app connection fields
      db.ref("name").withSchema(TableName.AppConnection).as("appConnectionName"),
      db.ref("app").withSchema(TableName.AppConnection).as("appConnectionApp"),
      db.ref("encryptedCredentials").withSchema(TableName.AppConnection).as("appConnectionEncryptedCredentials"),
      db.ref("orgId").withSchema(TableName.AppConnection).as("appConnectionOrgId"),
      db.ref("projectId").withSchema(TableName.AppConnection).as("appConnectionProjectId"),
      db.ref("method").withSchema(TableName.AppConnection).as("appConnectionMethod"),
      db.ref("description").withSchema(TableName.AppConnection).as("appConnectionDescription"),
      db.ref("version").withSchema(TableName.AppConnection).as("appConnectionVersion"),
      db.ref("gatewayId").withSchema(TableName.AppConnection).as("appConnectionGatewayId"),
      db.ref("gatewayPoolId").withSchema(TableName.AppConnection).as("appConnectionGatewayPoolId"),
      db.ref("createdAt").withSchema(TableName.AppConnection).as("appConnectionCreatedAt"),
      db.ref("updatedAt").withSchema(TableName.AppConnection).as("appConnectionUpdatedAt"),
      db
        .ref("isPlatformManagedCredentials")
        .withSchema(TableName.AppConnection)
        .as("appConnectionIsPlatformManagedCredentials"),
      db.ref("name").withSchema(TableName.PkiApplication).as("applicationName")
    );

  if (filter) {
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    void query.where(buildFindFilter(prependTableNameToFindFilter(TableName.PkiSync, filter)));
  }

  return query;
};

const basePkiSyncWithSubscriberQuery = ({
  filter,
  db,
  tx,
  processedRules
}: {
  db: TDbClient;
  filter?: PkiSyncFindFilter;
  tx?: Knex;
  processedRules?: ProcessedPermissionRules;
}) => {
  let query = (tx || db.replicaNode())(TableName.PkiSync)
    .leftJoin(TableName.AppConnection, `${TableName.PkiSync}.connectionId`, `${TableName.AppConnection}.id`)
    .leftJoin(TableName.PkiSubscriber, `${TableName.PkiSync}.subscriberId`, `${TableName.PkiSubscriber}.id`)
    .leftJoin(TableName.PkiApplication, `${TableName.PkiSync}.applicationId`, `${TableName.PkiApplication}.id`)
    .select(selectAllTableCols(TableName.PkiSync))
    .select(
      // app connection fields
      db.ref("name").withSchema(TableName.AppConnection).as("appConnectionName"),
      db.ref("app").withSchema(TableName.AppConnection).as("appConnectionApp"),
      db.ref("encryptedCredentials").withSchema(TableName.AppConnection).as("appConnectionEncryptedCredentials"),
      db.ref("orgId").withSchema(TableName.AppConnection).as("appConnectionOrgId"),
      db.ref("projectId").withSchema(TableName.AppConnection).as("appConnectionProjectId"),
      db.ref("method").withSchema(TableName.AppConnection).as("appConnectionMethod"),
      db.ref("description").withSchema(TableName.AppConnection).as("appConnectionDescription"),
      db.ref("version").withSchema(TableName.AppConnection).as("appConnectionVersion"),
      db.ref("gatewayId").withSchema(TableName.AppConnection).as("appConnectionGatewayId"),
      db.ref("gatewayPoolId").withSchema(TableName.AppConnection).as("appConnectionGatewayPoolId"),
      db.ref("createdAt").withSchema(TableName.AppConnection).as("appConnectionCreatedAt"),
      db.ref("updatedAt").withSchema(TableName.AppConnection).as("appConnectionUpdatedAt"),
      db
        .ref("isPlatformManagedCredentials")
        .withSchema(TableName.AppConnection)
        .as("appConnectionIsPlatformManagedCredentials"),
      db.ref("name").withSchema(TableName.PkiApplication).as("applicationName"),
      // pki subscriber fields
      db.ref("id").withSchema(TableName.PkiSubscriber).as("pkiSubscriberId"),
      db.ref("name").withSchema(TableName.PkiSubscriber).as("subscriberName")
    );

  if (filter) {
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    void query.where(buildFindFilter(prependTableNameToFindFilter(TableName.PkiSync, filter)));
  }

  if (processedRules) {
    query = applyProcessedPermissionRulesToQuery(query, TableName.PkiSync, processedRules) as typeof query;
  }

  return query;
};

const expandPkiSync = (pkiSync: Awaited<ReturnType<typeof basePkiSyncQuery>>[number]) => {
  const {
    appConnectionName,
    appConnectionApp,
    appConnectionEncryptedCredentials,
    appConnectionOrgId,
    appConnectionProjectId,
    appConnectionMethod,
    appConnectionDescription,
    appConnectionVersion,
    appConnectionGatewayId,
    appConnectionGatewayPoolId,
    appConnectionCreatedAt,
    appConnectionUpdatedAt,
    appConnectionIsPlatformManagedCredentials,
    ...el
  } = pkiSync;

  return {
    ...el,
    destination: el.destination as PkiSync,
    destinationConfig: el.destinationConfig as Record<string, unknown>,
    syncOptions: el.syncOptions as Record<string, unknown>,
    appConnectionName,
    appConnectionApp,
    connection: {
      id: el.connectionId,
      name: appConnectionName,
      app: appConnectionApp,
      encryptedCredentials: appConnectionEncryptedCredentials,
      orgId: appConnectionOrgId,
      projectId: appConnectionProjectId,
      method: appConnectionMethod,
      description: appConnectionDescription,
      version: appConnectionVersion,
      gatewayId: appConnectionGatewayId,
      gatewayPoolId: appConnectionGatewayPoolId,
      createdAt: appConnectionCreatedAt,
      updatedAt: appConnectionUpdatedAt,
      isPlatformManagedCredentials: appConnectionIsPlatformManagedCredentials
    }
  };
};

const expandPkiSyncWithSubscriber = (pkiSync: Awaited<ReturnType<typeof basePkiSyncWithSubscriberQuery>>[number]) => {
  const {
    appConnectionName,
    appConnectionApp,
    appConnectionEncryptedCredentials,
    appConnectionOrgId,
    appConnectionProjectId,
    appConnectionMethod,
    appConnectionDescription,
    appConnectionVersion,
    appConnectionGatewayId,
    appConnectionGatewayPoolId,
    appConnectionCreatedAt,
    appConnectionUpdatedAt,
    appConnectionIsPlatformManagedCredentials,
    pkiSubscriberId,
    subscriberName,
    ...el
  } = pkiSync;

  return {
    ...el,
    destination: el.destination as PkiSync,
    destinationConfig: el.destinationConfig as Record<string, unknown>,
    syncOptions: el.syncOptions as Record<string, unknown>,
    appConnectionName,
    appConnectionApp,
    connection: {
      id: el.connectionId,
      name: appConnectionName,
      app: appConnectionApp,
      encryptedCredentials: appConnectionEncryptedCredentials,
      orgId: appConnectionOrgId,
      projectId: appConnectionProjectId,
      method: appConnectionMethod,
      description: appConnectionDescription,
      version: appConnectionVersion,
      gatewayId: appConnectionGatewayId,
      gatewayPoolId: appConnectionGatewayPoolId,
      createdAt: appConnectionCreatedAt,
      updatedAt: appConnectionUpdatedAt,
      isPlatformManagedCredentials: appConnectionIsPlatformManagedCredentials
    },
    subscriber: pkiSubscriberId && subscriberName ? { id: pkiSubscriberId, name: subscriberName } : null
  };
};

export const pkiSyncDALFactory = (db: TDbClient) => {
  const pkiSyncOrm = ormify(db, TableName.PkiSync);

  const findByProjectId = async (projectId: string, tx?: Knex) => {
    try {
      const pkiSyncs = await basePkiSyncQuery({ filter: { projectId }, db, tx });
      return pkiSyncs.map(expandPkiSync);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find By Project ID - PKI Sync" });
    }
  };

  const findByProjectIdWithSubscribers = async (
    projectId: string,
    processedRules?: ProcessedPermissionRules,
    tx?: Knex,
    options?: { applicationId?: string | null; destination?: PkiSync }
  ) => {
    try {
      const filter: PkiSyncFindFilter = { projectId };
      if (options?.applicationId !== undefined) {
        (filter as Record<string, unknown>).applicationId = options.applicationId;
      }
      if (options?.destination) {
        (filter as Record<string, unknown>).destination = options.destination;
      }
      const pkiSyncs = await basePkiSyncWithSubscriberQuery({
        filter,
        db,
        tx,
        processedRules
      });
      return pkiSyncs.map(expandPkiSyncWithSubscriber);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find By Project ID With Subscribers - PKI Sync" });
    }
  };

  const findBySubscriberId = async (subscriberId: string, tx?: Knex) => {
    try {
      const pkiSyncs = await basePkiSyncQuery({ filter: { subscriberId }, db, tx });
      return pkiSyncs.map(expandPkiSync);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find By Subscriber ID - PKI Sync" });
    }
  };

  const findByIdAndProjectId = async (id: string, projectId: string, tx?: Knex) => {
    try {
      const pkiSync = await basePkiSyncQuery({ filter: { id, projectId }, db, tx }).first();
      return pkiSync ? expandPkiSync(pkiSync) : undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find By ID and Project ID - PKI Sync" });
    }
  };

  const findByNameAndProjectId = async (name: string, projectId: string, tx?: Knex) => {
    try {
      const pkiSync = await basePkiSyncQuery({ filter: { name, projectId }, db, tx }).first();
      return pkiSync ? expandPkiSync(pkiSync) : undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find By Name and Project ID - PKI Sync" });
    }
  };

  const findById = async (id: string, tx?: Knex) => {
    try {
      const pkiSync = await basePkiSyncQuery({ filter: { id }, db, tx }).first();
      return pkiSync ? expandPkiSync(pkiSync) : undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find By ID - PKI Sync" });
    }
  };

  const findOne = async (filter: Parameters<(typeof pkiSyncOrm)["findOne"]>[0], tx?: Knex) => {
    try {
      const pkiSync = await basePkiSyncQuery({ filter, db, tx }).first();
      return pkiSync ? expandPkiSync(pkiSync) : undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find One - PKI Sync" });
    }
  };

  const find = async (filter: Parameters<(typeof pkiSyncOrm)["find"]>[0], tx?: Knex) => {
    try {
      const pkiSyncs = await basePkiSyncQuery({ filter, db, tx });
      return pkiSyncs.map(expandPkiSync);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find - PKI Sync" });
    }
  };

  const findByDestinationAndOrgId = async (destination: PkiSync, orgId: string, tx?: Knex) => {
    try {
      const pkiSyncs = await basePkiSyncQuery({ filter: { destination }, db, tx }).where(
        `${TableName.AppConnection}.orgId`,
        orgId
      );
      return pkiSyncs.map(expandPkiSync);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find By Destination And Org ID - PKI Sync" });
    }
  };

  // Windows Server Certificate Store syncs in an organization, other than one, that link one of these certificates, whose linked row
  // carries one of these thumbprints (a renewal not synced yet), or whose record names one of these thumbprints. Each
  // comes with the linked rows that matched.
  const findWindowsCertificateStoreSyncsHoldingCertificates = async (
    {
      orgId,
      excludePkiSyncId,
      certificateIds,
      thumbprints
    }: { orgId: string; excludePkiSyncId: string; certificateIds: string[]; thumbprints: string[] },
    tx?: Knex
  ) => {
    try {
      if (certificateIds.length === 0 && thumbprints.length === 0) return [];
      const links = (await (tx || db.replicaNode())(TableName.CertificateSync)
        .join(TableName.PkiSync, `${TableName.PkiSync}.id`, `${TableName.CertificateSync}.pkiSyncId`)
        .join(TableName.AppConnection, `${TableName.AppConnection}.id`, `${TableName.PkiSync}.connectionId`)
        .where(`${TableName.AppConnection}.orgId`, orgId)
        .where(`${TableName.PkiSync}.destination`, PkiSync.WindowsCertificateStore)
        .whereNot(`${TableName.PkiSync}.id`, excludePkiSyncId)
        .where((qb) => {
          void qb
            .whereIn(`${TableName.CertificateSync}.certificateId`, certificateIds)
            .orWhereIn(`${TableName.CertificateSync}.externalIdentifier`, thumbprints);
        })
        .select(
          `${TableName.CertificateSync}.pkiSyncId`,
          `${TableName.CertificateSync}.certificateId`,
          `${TableName.CertificateSync}.externalIdentifier`
        )) as Array<{ pkiSyncId: string; certificateId: string; externalIdentifier: string | null }>;
      const linkingSyncIds = [...new Set(links.map((link) => link.pkiSyncId))];
      const syncs = await basePkiSyncQuery({ filter: { destination: PkiSync.WindowsCertificateStore }, db, tx })
        .where(`${TableName.AppConnection}.orgId`, orgId)
        .whereNot(`${TableName.PkiSync}.id`, excludePkiSyncId)
        .where((qb) => {
          void qb.whereIn(`${TableName.PkiSync}.id`, linkingSyncIds);
          if (thumbprints.length > 0) {
            void qb.orWhereRaw(`??->'imported' @> ANY(?::jsonb[])`, [
              `${TableName.PkiSync}.destinationState`,
              thumbprints.map((thumbprint) => JSON.stringify([{ thumbprint }]))
            ]);
          }
        });
      return syncs.map(expandPkiSync).map((sync) => ({
        ...sync,
        links: links.filter((link) => link.pkiSyncId === sync.id)
      }));
    } catch (error) {
      throw new DatabaseError({
        error,
        name: "Find Windows Server Certificate Store syncs holding certificates - PKI Sync"
      });
    }
  };

  // Reads the sync's destinationState with its row locked and writes what update returns, in one transaction, so a run
  // that saves while another is saving reads what the other wrote.
  const updateDestinationState = async (id: string, update: (stored: unknown) => unknown) =>
    pkiSyncOrm.transaction(async (tx) => {
      const row = (await tx(TableName.PkiSync).where({ id }).forUpdate().first("destinationState")) as
        | { destinationState: unknown }
        | undefined;
      const next = update(row?.destinationState);
      await tx(TableName.PkiSync)
        .where({ id })
        .update({ destinationState: JSON.stringify(next) });
      return next;
    });

  const create = async (data: Parameters<(typeof pkiSyncOrm)["create"]>[0]) => {
    const pkiSync = (await pkiSyncOrm.transaction(async (tx) => {
      const sync = await pkiSyncOrm.create(data, tx);
      return basePkiSyncQuery({ filter: { id: sync.id }, db, tx }).first();
    }))!;

    return expandPkiSync(pkiSync);
  };

  const updateById = async (syncId: string, data: Parameters<(typeof pkiSyncOrm)["updateById"]>[1], outerTx?: Knex) => {
    const run = async (tx: Knex) => {
      const sync = await pkiSyncOrm.updateById(syncId, data, tx);
      return basePkiSyncQuery({ filter: { id: sync.id }, db, tx }).first();
    };

    const pkiSync = (outerTx ? await run(outerTx) : await pkiSyncOrm.transaction(run))!;

    return expandPkiSync(pkiSync);
  };

  const findByScope = async (
    { projectId, applicationId, syncIds }: { projectId: string; applicationId?: string; syncIds?: string[] },
    tx?: Knex
  ): Promise<Array<{ id: string; applicationId: string | null }>> => {
    if (syncIds && syncIds.length === 0) return [];
    try {
      const query = (tx || db.primaryNode())(TableName.PkiSync).where({
        projectId,
        ...(applicationId ? { applicationId } : {})
      });
      if (syncIds) {
        void query.whereRaw(`"${TableName.PkiSync}"."id" = ANY(?::uuid[])`, [syncIds]);
      }
      return await query.select<Array<{ id: string; applicationId: string | null }>>("id", "applicationId");
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI syncs by scope" });
    }
  };

  const findFilteredSyncIds = async (limit: number, afterId?: string): Promise<string[]> => {
    try {
      let query = db
        .replicaNode()(TableName.PkiSync)
        .whereNotNull(`${TableName.PkiSync}.applicationId`)
        .whereNotNull(`${TableName.PkiSync}.filters`);

      if (afterId) query = query.where(`${TableName.PkiSync}.id`, ">", afterId);

      const rows = (await query
        .select(`${TableName.PkiSync}.id`)
        .orderBy(`${TableName.PkiSync}.id`, "asc")
        .limit(limit)) as Array<{ id: string }>;

      return rows.map(({ id }) => id);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find filtered PKI sync ids" });
    }
  };

  const findPkiSyncsWithExpiredCertificates = async (): Promise<Array<{ id: string; subscriberId: string }>> => {
    try {
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      yesterday.setHours(0, 0, 0, 0);

      const today = new Date();
      today.setHours(0, 0, 0, 0);

      const pkiSyncs = (await db
        .replicaNode()(TableName.PkiSync)
        .select(`${TableName.PkiSync}.id`, `${TableName.PkiSync}.subscriberId`)
        .innerJoin(
          TableName.Certificate,
          `${TableName.PkiSync}.subscriberId`,
          `${TableName.Certificate}.pkiSubscriberId`
        )
        .where(`${TableName.Certificate}.notAfter`, ">=", yesterday)
        .where(`${TableName.Certificate}.notAfter`, "<", today)
        .whereNotNull(`${TableName.Certificate}.pkiSubscriberId`)
        .whereNull(`${TableName.Certificate}.deletedAt`)
        .whereNotNull(`${TableName.PkiSync}.subscriberId`)
        .groupBy(`${TableName.PkiSync}.id`, `${TableName.PkiSync}.subscriberId`)) as Array<{
        id: string;
        subscriberId: string;
      }>;

      return pkiSyncs;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI syncs with expired certificates" });
    }
  };

  const $whereHealthCheckStillConfigured = (builder: Knex.QueryBuilder) => {
    void builder.whereRaw(
      `("${TableName.PkiSync}"."syncOptions" ->> '${HEALTH_CHECK_COMMAND_OPTION_KEY}') IS NOT NULL`
    );
  };

  const recordHealthCheckOutcome = async (
    syncId: string,
    outcome: { status: PkiSyncStatus.Succeeded | PkiSyncStatus.Failed; message: string | null; ranAt: Date },
    tx?: Knex,
    expected?: { connectionId?: string; command?: string; destinationConfig?: Record<string, unknown> }
  ) => {
    try {
      const query = (tx || db)(TableName.PkiSync).where({ id: syncId }).where($whereHealthCheckStillConfigured);
      if (expected?.connectionId) {
        void query.where({ connectionId: expected.connectionId });
      }
      if (expected?.command) {
        void query.whereRaw(`("${TableName.PkiSync}"."syncOptions" ->> '${HEALTH_CHECK_COMMAND_OPTION_KEY}') = ?`, [
          expected.command
        ]);
      }
      if (expected?.destinationConfig) {
        void query.whereRaw(`"${TableName.PkiSync}"."destinationConfig" = ?::jsonb`, [
          JSON.stringify(expected.destinationConfig)
        ]);
      }
      return await query.update({
        lastHealthCheckRanAt: outcome.ranAt,
        lastHealthCheckStatus: outcome.status,
        lastHealthCheckMessage: outcome.message
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "Record health check outcome - PKI Sync" });
    }
  };

  const findFailureNotificationRecipients = async (
    pkiSync: { projectId: string; applicationId: string },
    tx?: Knex
  ): Promise<string[]> => {
    try {
      const knex = tx || db.replicaNode();
      const query = knex(TableName.Membership)
        .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
        .leftJoin(
          TableName.UserGroupMembership,
          `${TableName.UserGroupMembership}.groupId`,
          `${TableName.Membership}.actorGroupId`
        )
        .where(`${TableName.MembershipRole}.role`, ProjectMembershipRole.Admin)
        .where(`${TableName.Membership}.isActive`, true)
        .where((builder) => {
          void builder
            .whereNull(`${TableName.MembershipRole}.temporaryAccessEndTime`)
            .orWhere(`${TableName.MembershipRole}.temporaryAccessEndTime`, ">", new Date());
        })
        .where(`${TableName.Membership}.scopeProjectId`, pkiSync.projectId);

      void query
        .where(`${TableName.Membership}.scope`, RESOURCE_SCOPE)
        .where(`${TableName.Membership}.scopeResourceType`, ResourceType.CertificateApplication)
        .where(`${TableName.Membership}.scopeResourceId`, pkiSync.applicationId);

      const rows = await query.select(
        `${TableName.Membership}.actorUserId`,
        `${TableName.UserGroupMembership}.userId as groupUserId`
      );

      return [
        ...new Set(
          rows
            .map(
              (row) =>
                (row as { actorUserId?: string; groupUserId?: string }).actorUserId ??
                (row as { groupUserId?: string }).groupUserId
            )
            .filter(Boolean)
        )
      ] as string[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI sync failure notification recipients" });
    }
  };

  const findPkiSyncsWithHealthCheckCommand = async () => {
    try {
      return (await db
        .replicaNode()(TableName.PkiSync)
        .join(TableName.Project, `${TableName.PkiSync}.projectId`, `${TableName.Project}.id`)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .select(`${TableName.PkiSync}.id`)
        .where($whereHealthCheckStillConfigured)
        .orderBy(`${TableName.PkiSync}.createdAt`, "asc")) as Array<{ id: string }>;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI syncs with a healthCheck command" });
    }
  };

  const primaryNode = () => db.primaryNode();

  return {
    primaryNode,
    ...pkiSyncOrm,
    recordHealthCheckOutcome,
    findFailureNotificationRecipients,
    findPkiSyncsWithHealthCheckCommand,
    findByProjectId,
    findByProjectIdWithSubscribers,
    findBySubscriberId,
    findByIdAndProjectId,
    findByNameAndProjectId,
    findById,
    findOne,
    find,
    findByDestinationAndOrgId,
    findWindowsCertificateStoreSyncsHoldingCertificates,
    updateDestinationState,
    create,
    updateById,
    findByScope,
    findFilteredSyncIds,
    findPkiSyncsWithExpiredCertificates
  };
};
