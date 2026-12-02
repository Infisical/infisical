import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName, TPamAccountTemplates } from "@app/db/schemas";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { ormify } from "@app/lib/knex";

import { ACCOUNT_NEEDS_ROTATION_ACCOUNT_SQL, ACCOUNT_WILL_ROTATE_SQL } from "../pam-account-rotation/pam-rotation-fns";
import { PamAccountType } from "../pam/pam-enums";
import { pamProjectIdsInOrgTree } from "../pam/pam-resource-limit-fns";

export type TPamAccountTemplateWithCount = TPamAccountTemplates & { accountCount: number };

export type TPamAccountTemplateDALFactory = ReturnType<typeof pamAccountTemplateDALFactory>;

export const pamAccountTemplateDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.PamAccountTemplate);

  const findByProjectId = async (
    projectId: string,
    filters?: { search?: string; type?: PamAccountType },
    tx?: Knex
  ): Promise<TPamAccountTemplateWithCount[]> => {
    const qb = (tx || db.replicaNode())(TableName.PamAccountTemplate)
      .leftJoin(TableName.PamAccount, `${TableName.PamAccount}.templateId`, `${TableName.PamAccountTemplate}.id`)
      .where(`${TableName.PamAccountTemplate}.projectId`, projectId);

    if (filters?.search) {
      const sanitized = sanitizeSqlLikeString(filters.search);
      void qb.where((inner) => {
        void inner
          .whereILike(`${TableName.PamAccountTemplate}.name`, `%${sanitized}%`)
          .orWhereILike(`${TableName.PamAccountTemplate}.type`, `%${sanitized}%`);
      });
    }
    if (filters?.type) {
      void qb.where(`${TableName.PamAccountTemplate}.type`, filters.type);
    }

    return qb
      .groupBy(`${TableName.PamAccountTemplate}.id`)
      .select(`${TableName.PamAccountTemplate}.*`, db.raw(`COUNT(${TableName.PamAccount}.id)::int as "accountCount"`))
      .orderBy(`${TableName.PamAccountTemplate}.name`, "asc") as unknown as Promise<TPamAccountTemplateWithCount[]>;
  };

  const countAccountsByTemplateId = async (templateId: string, tx?: Knex) => {
    const [result] = (await (tx || db.replicaNode())(TableName.PamAccount)
      .where({ templateId })
      .count("id as count")) as unknown as [{ count: string }];
    return Number(result.count);
  };

  const getTemplateRotationStats = async (templateId: string, tx?: Knex) => {
    const [result] = (await (tx || db.replicaNode())(TableName.PamAccount)
      .where({ templateId })
      .select(
        db.raw(`count(*) as "accountCount"`),
        db.raw(`count(*) FILTER (WHERE ${ACCOUNT_WILL_ROTATE_SQL}) as "willRotate"`),
        db.raw(`count(*) FILTER (WHERE ${ACCOUNT_NEEDS_ROTATION_ACCOUNT_SQL}) as "needsRotationAccount"`)
      )) as unknown as [{ accountCount: string; willRotate: string; needsRotationAccount: string }];
    return {
      accountCount: Number(result.accountCount),
      willRotate: Number(result.willRotate),
      needsRotationAccount: Number(result.needsRotationAccount)
    };
  };

  const findByGatewayId = async (gatewayId: string, tx?: Knex) =>
    (tx || db.replicaNode())(TableName.PamAccountTemplate)
      .where(`${TableName.PamAccountTemplate}.gatewayId`, gatewayId)
      .select("id", "name", "type");

  const countByGatewayIds = async (gatewayIds: string[], tx?: Knex) =>
    (await (tx || db.replicaNode())(TableName.PamAccountTemplate)
      .whereIn(`${TableName.PamAccountTemplate}.gatewayId`, gatewayIds)
      .groupBy(`${TableName.PamAccountTemplate}.gatewayId`)
      .select(`${TableName.PamAccountTemplate}.gatewayId as id`, db.raw("count(*)::int as count"))) as {
      id: string;
      count: number;
    }[];

  const countInOrgTree = async (rootOrgId: string, tx?: Knex) => {
    const conn = tx || db;
    const [result] = (await conn(TableName.PamAccountTemplate)
      .whereIn("projectId", pamProjectIdsInOrgTree(conn, rootOrgId))
      .count("id as count")) as unknown as [{ count: string }];
    return Number(result.count);
  };

  return {
    ...orm,
    findByProjectId,
    countAccountsByTemplateId,
    countInOrgTree,
    getTemplateRotationStats,
    findByGatewayId,
    countByGatewayIds
  };
};
