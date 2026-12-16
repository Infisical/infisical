import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName, TAppConnections } from "@app/db/schemas";
import { buildFindFilter, orgTreeIds, ormify, prependTableNameToFindFilter, selectAllTableCols } from "@app/lib/knex";
import { transformUsageToProjects } from "@app/services/app-connection/app-connection-fns";

import { TAppConnection } from "./app-connection-types";
import { AppConnectionCredentialRotationStatus } from "./credential-rotation";
import { AppConnectionCredentialRotationRotateAtUtcSchema } from "./credential-rotation/app-connection-credential-rotation-schemas";

export type TAppConnectionDALFactory = ReturnType<typeof appConnectionDALFactory>;

type AppConnectionFindFilter = Parameters<typeof buildFindFilter<TAppConnections>>[0];

export const appConnectionDALFactory = (db: TDbClient) => {
  const appConnectionOrm = ormify(db, TableName.AppConnection);

  const findWithProjectDetails = async (filter: AppConnectionFindFilter, tx?: Knex) => {
    const query = (tx || db.replicaNode())(TableName.AppConnection)
      .leftJoin(TableName.Project, `${TableName.AppConnection}.projectId`, `${TableName.Project}.id`)
      .whereNull(`${TableName.Project}.deleteAfter`)
      .leftJoin(
        TableName.AppConnectionCredentialRotation,
        `${TableName.AppConnection}.id`,
        `${TableName.AppConnectionCredentialRotation}.connectionId`
      )
      .select(selectAllTableCols(TableName.AppConnection))
      .select(
        db.ref("rotationInterval").withSchema(TableName.AppConnectionCredentialRotation).as("rotationInterval"),
        db.ref("rotateAtUtc").withSchema(TableName.AppConnectionCredentialRotation).as("rotateAtUtc"),
        db.ref("rotationStatus").withSchema(TableName.AppConnectionCredentialRotation).as("rotationStatus"),
        db
          .ref("encryptedLastRotationMessage")
          .withSchema(TableName.AppConnectionCredentialRotation)
          .as("encryptedLastRotationMessage"),
        db.ref("nextRotationAt").withSchema(TableName.AppConnectionCredentialRotation).as("nextRotationAt")
      )
      .select(
        // project
        db.ref("name").withSchema(TableName.Project).as("projectName"),
        db.ref("type").withSchema(TableName.Project).as("projectType"),
        db.ref("slug").withSchema(TableName.Project).as("projectSlug")
      );

    if (filter) {
      /* eslint-disable @typescript-eslint/no-misused-promises */
      void query.where(buildFindFilter(prependTableNameToFindFilter(TableName.AppConnection, filter)));
    }

    const connections = await query;

    return connections.map(({ projectName, projectSlug, projectType, projectId, ...connection }) => {
      let rotation:
        | (Omit<NonNullable<TAppConnection["rotation"]>, "lastRotationMessage"> & {
            encryptedLastRotationMessage?: Buffer | null;
          })
        | undefined
        | null;

      if (connection.rotateAtUtc) {
        const parsedRotationAtUtc = AppConnectionCredentialRotationRotateAtUtcSchema.safeParse(connection.rotateAtUtc);

        if (parsedRotationAtUtc.success) {
          rotation = {
            rotationInterval: connection.rotationInterval,
            nextRotationAt: connection.nextRotationAt,
            encryptedLastRotationMessage: connection.encryptedLastRotationMessage,
            rotationStatus: connection.rotationStatus as AppConnectionCredentialRotationStatus,
            rotateAtUtc: parsedRotationAtUtc.data
          };
        }
      }

      return {
        ...connection,
        rotation,
        projectId,
        project: projectId
          ? {
              name: projectName,
              type: projectType,
              slug: projectSlug,
              id: projectId
            }
          : null
      };
    });
  };

  const findAppConnectionUsageById = async (connectionId: string, tx?: Knex) => {
    const secretSyncs = await (tx || db.replicaNode())(TableName.SecretSync)
      .where(`${TableName.SecretSync}.connectionId`, connectionId)
      .join(TableName.Project, `${TableName.SecretSync}.projectId`, `${TableName.Project}.id`)
      .select(
        db.ref("name").withSchema(TableName.SecretSync),
        db.ref("id").withSchema(TableName.SecretSync),
        db.ref("projectId").withSchema(TableName.SecretSync),
        db.ref("name").as("projectName").withSchema(TableName.Project),
        db.ref("slug").as("projectSlug").withSchema(TableName.Project),
        db.ref("type").as("projectType").withSchema(TableName.Project)
      );

    const secretRotations = await (tx || db.replicaNode())(TableName.SecretRotationV2)
      .where(`${TableName.SecretRotationV2}.connectionId`, connectionId)
      .join(TableName.SecretFolder, `${TableName.SecretRotationV2}.folderId`, `${TableName.SecretFolder}.id`)
      .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
      .whereNull(`${TableName.Environment}.deleteAfter`)
      .join(TableName.Project, `${TableName.Environment}.projectId`, `${TableName.Project}.id`)
      .select(
        db.ref("name").withSchema(TableName.SecretRotationV2),
        db.ref("id").withSchema(TableName.SecretRotationV2),
        db.ref("id").as("projectId").withSchema(TableName.Project),
        db.ref("name").as("projectName").withSchema(TableName.Project),
        db.ref("slug").as("projectSlug").withSchema(TableName.Project),
        db.ref("type").as("projectType").withSchema(TableName.Project)
      );

    const externalCas = await (tx || db.replicaNode())(TableName.ExternalCertificateAuthority)
      .where(`${TableName.ExternalCertificateAuthority}.appConnectionId`, connectionId)
      .orWhere(`${TableName.ExternalCertificateAuthority}.dnsAppConnectionId`, connectionId)
      .join(
        TableName.CertificateAuthority,
        `${TableName.ExternalCertificateAuthority}.caId`,
        `${TableName.CertificateAuthority}.id`
      )
      .join(TableName.Project, `${TableName.CertificateAuthority}.projectId`, `${TableName.Project}.id`)
      .select(
        db.ref("name").withSchema(TableName.CertificateAuthority),
        db.ref("id").withSchema(TableName.ExternalCertificateAuthority),
        db.ref("appConnectionId").withSchema(TableName.ExternalCertificateAuthority),
        db.ref("dnsAppConnectionId").withSchema(TableName.ExternalCertificateAuthority),
        db.ref("id").as("projectId").withSchema(TableName.Project),
        db.ref("name").as("projectName").withSchema(TableName.Project),
        db.ref("slug").as("projectSlug").withSchema(TableName.Project),
        db.ref("type").as("projectType").withSchema(TableName.Project)
      );

    const dataSources = await (tx || db.replicaNode())(TableName.SecretScanningDataSource)
      .where(`${TableName.SecretScanningDataSource}.connectionId`, connectionId)
      .join(TableName.Project, `${TableName.SecretScanningDataSource}.projectId`, `${TableName.Project}.id`)
      .select(
        db.ref("name").withSchema(TableName.SecretScanningDataSource),
        db.ref("id").withSchema(TableName.SecretScanningDataSource),
        db.ref("id").as("projectId").withSchema(TableName.Project),
        db.ref("name").as("projectName").withSchema(TableName.Project),
        db.ref("slug").as("projectSlug").withSchema(TableName.Project),
        db.ref("type").as("projectType").withSchema(TableName.Project)
      );

    return transformUsageToProjects({
      secretSyncs,
      secretRotations,
      dataSources,
      externalCas
    });
  };

  const findByGatewayId = async (gatewayId: string, tx?: Knex) => {
    const docs = await (tx || db.replicaNode())(TableName.AppConnection)
      .leftJoin(TableName.Project, `${TableName.AppConnection}.projectId`, `${TableName.Project}.id`)
      .where(`${TableName.AppConnection}.gatewayId`, gatewayId)
      .select(
        db.ref("id").withSchema(TableName.AppConnection),
        db.ref("name").withSchema(TableName.AppConnection),
        db.ref("app").withSchema(TableName.AppConnection),
        db.ref("projectId").withSchema(TableName.AppConnection),
        db.ref("name").withSchema(TableName.Project).as("projectName")
      );

    return docs;
  };

  const countByGatewayId = async (gatewayId: string, tx?: Knex) => {
    const result = await (tx || db.replicaNode())(TableName.AppConnection)
      .where(`${TableName.AppConnection}.gatewayId`, gatewayId)
      .count("id")
      .first();

    return parseInt(String(result?.count || "0"), 10);
  };

  const findByGatewayPoolId = async (gatewayPoolId: string, tx?: Knex) => {
    const docs = await (tx || db.replicaNode())(TableName.AppConnection)
      .leftJoin(TableName.Project, `${TableName.AppConnection}.projectId`, `${TableName.Project}.id`)
      .where(`${TableName.AppConnection}.gatewayPoolId`, gatewayPoolId)
      .select(
        db.ref("id").withSchema(TableName.AppConnection),
        db.ref("name").withSchema(TableName.AppConnection),
        db.ref("app").withSchema(TableName.AppConnection),
        db.ref("projectId").withSchema(TableName.AppConnection),
        db.ref("name").withSchema(TableName.Project).as("projectName")
      );

    return docs;
  };

  const countByGatewayPoolId = async (gatewayPoolId: string, tx?: Knex) => {
    const result = await (tx || db.replicaNode())(TableName.AppConnection)
      .where(`${TableName.AppConnection}.gatewayPoolId`, gatewayPoolId)
      .count("id")
      .first();

    return parseInt(String(result?.count || "0"), 10);
  };

  // Org- and project-scoped connections both count. Those in a project waiting out its deletion grace period are
  // hidden from the list, so the customer couldn't delete them to free a slot.
  const countInOrgTree = async (rootOrgId: string, tx?: Knex) => {
    const knex = tx || db.replicaNode();
    const result = await knex(TableName.AppConnection)
      .leftJoin(TableName.Project, `${TableName.AppConnection}.projectId`, `${TableName.Project}.id`)
      .whereIn(`${TableName.AppConnection}.orgId`, orgTreeIds(knex, rootOrgId))
      .whereNull(`${TableName.Project}.deleteAfter`)
      .count(`${TableName.AppConnection}.id`, { as: "count" })
      .first();

    return parseInt(String((result as { count?: string | number } | undefined)?.count || "0"), 10);
  };

  const countByProjectId = async (projectId: string, tx?: Knex) => {
    const result = await (tx || db.replicaNode())(TableName.AppConnection).where({ projectId }).count("id").first();
    return parseInt(String(result?.count || "0"), 10);
  };

  // Device posture keeps connection IDs in JSON, so no foreign key stops a delete
  const findDevicePostureUsage = async (connectionId: string, tx?: Knex) => {
    const providers = JSON.stringify([{ connectionId }]);
    const templates = await (tx || db.replicaNode())(TableName.PamAccountTemplate)
      .whereRaw(`policies -> 'device-posture' -> 'providers' @> ?::jsonb`, [providers])
      .select("name");
    return templates.map((template: { name: string }) => template.name);
  };

  const lockByIdForUpdate = async (id: string, tx: Knex) =>
    tx(TableName.AppConnection).where({ id }).forUpdate().first<Pick<TAppConnections, "id"> | undefined>("id");

  const findExistingIdsForKeyShare = async (ids: string[], tx: Knex) => {
    const rows = await tx(TableName.AppConnection)
      .whereIn("id", ids)
      .orderBy("id")
      .forKeyShare()
      .select<Pick<TAppConnections, "id">[]>("id");
    return rows.map(({ id }) => id);
  };

  return {
    ...appConnectionOrm,
    findDevicePostureUsage,
    lockByIdForUpdate,
    findExistingIdsForKeyShare,
    findAppConnectionUsageById,
    findWithProjectDetails,
    findByGatewayId,
    countByGatewayId,
    findByGatewayPoolId,
    countByGatewayPoolId,
    countInOrgTree,
    countByProjectId
  };
};
