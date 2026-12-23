import {
  AppConnectionCredentialRotationsSchema,
  TableName,
  TAppConnectionCredentialRotations,
  TAppConnections
} from "@app/db/schemas";
import { inList, TReadOptions, toCount, TStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresConstraintViolation, hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { orgTreeIds, selectAllTableCols } from "@app/lib/knex";

import { AppConnection } from "../models/app-connection";
import { AppConnectionProvider } from "../models/app-connection-enums";
import { GitHubConnectionMethod } from "../models/providers/github/github-connection-enums";
import {
  TAppConnectionListing,
  TAppConnectionStore,
  TConnectionListingFilter,
  TGatewayConnectionSummary,
  TSaveCondition
} from "../services/dependencies";
import { selectJoinedColumns, splitJoinedRow } from "./joined-columns";
import { connectionFromRow, rotationFromRow } from "./row-mappers";

const ROTATION_PREFIX = "rotation_";
const ROTATION_COLUMNS = Object.keys(AppConnectionCredentialRotationsSchema.shape);

const AUTO_APPROVAL_BLOCKER =
  "Cannot delete this App Connection because one or more approval policies use it in their auto-approval rules. Remove it from those rules first.";

const IAC_CREDENTIALS_BLOCKER =
  "Cannot delete this App Connection because an Infrastructure Management project or stack gets its AWS credentials through it. Choose another connection in that project's or stack's settings, or remove its AWS credentials, first.";

// FKs that block a delete, and what the admin has to change to unblock it.
const DELETE_BLOCKERS: Record<string, string> = {
  iac_cloud_credentials_appconnectionid_foreign: IAC_CREDENTIALS_BLOCKER,
  iac_cloud_credentials_planappconnectionid_foreign: IAC_CREDENTIALS_BLOCKER,
  approval_policy_auto_approval_inputs_connectionid_foreign: AUTO_APPROVAL_BLOCKER,
  approval_policy_auto_approval_conditions_connectionid_foreign: AUTO_APPROVAL_BLOCKER,
  auto_approval_condition_contexts_connectionid_foreign: AUTO_APPROVAL_BLOCKER,
  organizations_aiconnectionid_foreign:
    "Cannot delete this App Connection because the organization's AI features use it. Change the connection under Organization Settings > General > Model Selection first.",
  certificate_authority_secret_appconnectionid_foreign:
    "Cannot delete this App Connection because a certificate authority signs with an AWS KMS key reached through it. Delete that certificate authority first.",
  pki_microsoft_autoenrollment_configs_appconnectionid_foreign:
    "Cannot delete this App Connection because Microsoft Autoenrollment on an application's certificate profile looks up computers through it. Turn off Microsoft Autoenrollment there, or pick another LDAP connection, first."
};

const IN_USE_MESSAGE =
  "Cannot delete App Connection with existing connections. Remove all existing connections and try again.";

// These answer 400, as the API always has; StateConflictError would change them to 409.
const nameTaken = (name: string) =>
  new RuleViolationError({ message: `An App Connection with the name "${name}" already exists` });

const inUse = (error: unknown) => {
  const constraint = Object.keys(DELETE_BLOCKERS).find((name) =>
    hasPostgresConstraintViolation(error, DatabaseErrorCode.ForeignKeyViolation, name)
  );
  return new RuleViolationError({ message: constraint ? DELETE_BLOCKERS[constraint] : IN_USE_MESSAGE, cause: error });
};

export class AppConnectionStore implements TAppConnectionStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<AppConnection | null> {
    try {
      const row = await this.connection.reader(options)(TableName.AppConnection).where({ id }).first();
      return row ? connectionFromRow(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: findById" });
    }
  }

  async findByIds(
    ids: string[],
    filter: { orgId?: string; provider?: AppConnectionProvider } = {},
    options?: TReadOptions
  ): Promise<AppConnection[]> {
    if (ids.length === 0) return [];
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.AppConnection).where(inList(knex, `${TableName.AppConnection}.id`, ids, "uuid"));
      if (filter.orgId) void query.where({ orgId: filter.orgId });
      if (filter.provider) void query.where({ app: filter.provider });
      return (await query).map(connectionFromRow);
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: findByIds" });
    }
  }

  async findByName(
    { name, orgId, projectId }: { name: string; orgId: string; projectId?: string },
    options?: TReadOptions
  ): Promise<AppConnection | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.AppConnection)
        .where(projectId ? { name, projectId } : { name, orgId, projectId: null })
        .first();
      return row ? connectionFromRow(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: findByName" });
    }
  }

  async listByProvider(
    filter: { provider: AppConnectionProvider } & ({ projectId: string } | { orgId: string }),
    options?: TReadOptions
  ): Promise<AppConnection[]> {
    try {
      const rows = await this.connection
        .reader(options)(TableName.AppConnection)
        .where(
          "projectId" in filter
            ? { app: filter.provider, projectId: filter.projectId }
            : { app: filter.provider, orgId: filter.orgId, projectId: null }
        );
      return rows.map(connectionFromRow);
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: listByProvider" });
    }
  }

  async listWithDetails(filter: TConnectionListingFilter, options?: TReadOptions): Promise<TAppConnectionListing[]> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.AppConnection)
        .leftJoin(TableName.Project, `${TableName.AppConnection}.projectId`, `${TableName.Project}.id`)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .leftJoin(
          TableName.AppConnectionCredentialRotation,
          `${TableName.AppConnection}.id`,
          `${TableName.AppConnectionCredentialRotation}.connectionId`
        )
        .where(
          "projectId" in filter ? `${TableName.AppConnection}.projectId` : `${TableName.AppConnection}.orgId`,
          "projectId" in filter ? filter.projectId : filter.orgId
        )
        .select(selectAllTableCols(TableName.AppConnection))
        .select(
          ...selectJoinedColumns(knex, TableName.AppConnectionCredentialRotation, ROTATION_COLUMNS, ROTATION_PREFIX),
          knex.ref("name").withSchema(TableName.Project).as("projectName"),
          knex.ref("type").withSchema(TableName.Project).as("projectType"),
          knex.ref("slug").withSchema(TableName.Project).as("projectSlug")
        );
      if (filter.provider) void query.where(`${TableName.AppConnection}.app`, filter.provider);

      const rows = (await query) as Record<string, unknown>[];

      return rows.map((row) => {
        const { main, joined } = splitJoinedRow(row, ROTATION_PREFIX);
        const { projectName, projectSlug, projectType, ...connectionRow } = main as TAppConnections & {
          projectName: string;
          projectSlug: string;
          projectType: string;
        };
        return {
          connection: connectionFromRow(connectionRow),
          rotation: joined ? rotationFromRow(joined as TAppConnectionCredentialRotations) : null,
          project: connectionRow.projectId
            ? { id: connectionRow.projectId, name: projectName, type: projectType, slug: projectSlug }
            : null
        };
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: listWithDetails" });
    }
  }

  async insert(connection: AppConnection): Promise<AppConnection> {
    try {
      // DB sets the timestamps so they follow its clock, not the pod's.
      const { createdAt, updatedAt, ...columns } = connection.toJSON();
      const [row] = await this.connection.writer()(TableName.AppConnection).insert(columns).returning("*");
      return connectionFromRow(row);
    } catch (error) {
      if (hasPostgresErrorCode(error, DatabaseErrorCode.UniqueViolation)) throw nameTaken(connection.name);
      throw new DatabaseError({ error, name: "AppConnection: insert" });
    }
  }

  async save(connection: AppConnection, condition: TSaveCondition = {}): Promise<AppConnection | null> {
    try {
      const query = this.connection.writer()(TableName.AppConnection).where({ id: connection.id });
      if (condition.ifCredentials) void query.where({ encryptedCredentials: condition.ifCredentials });
      // Always write orgId so even a no-op save bumps updatedAt.
      const [row] = await query.update({ orgId: connection.orgId, ...connection.pendingChanges() }).returning("*");
      return row ? connectionFromRow(row) : null;
    } catch (error) {
      if (hasPostgresErrorCode(error, DatabaseErrorCode.UniqueViolation)) throw nameTaken(connection.name);
      throw new DatabaseError({ error, name: "AppConnection: save" });
    }
  }

  async delete(connection: AppConnection): Promise<AppConnection | null> {
    try {
      const knex = this.connection.writer();
      // Check deferred FKs now, so an in-use connection fails here and the caller can say what's using it.
      await knex.raw("SET CONSTRAINTS ALL IMMEDIATE");
      const [row] = await knex(TableName.AppConnection).where({ id: connection.id }).delete().returning("*");
      return row ? connectionFromRow(row) : null;
    } catch (error) {
      if (hasPostgresErrorCode(error, DatabaseErrorCode.ForeignKeyViolation)) throw inUse(error);
      throw new DatabaseError({ error, name: "AppConnection: delete" });
    }
  }

  async lockForUpdate(id: string): Promise<void> {
    try {
      await this.connection.writer()(TableName.AppConnection).where({ id }).forUpdate().first("id");
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: lockForUpdate" });
    }
  }

  async lockExistingForKeyShare(ids: string[]): Promise<string[]> {
    try {
      const rows = await this.connection
        .writer()(TableName.AppConnection)
        .whereIn("id", ids)
        .orderBy("id")
        .forKeyShare()
        .select("id");
      return rows.map(({ id }) => id);
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: lockExistingForKeyShare" });
    }
  }

  async listByGateway(
    target: { gatewayId: string } | { gatewayPoolId: string },
    options?: TReadOptions
  ): Promise<TGatewayConnectionSummary[]> {
    try {
      const knex = this.connection.reader(options);
      return await knex(TableName.AppConnection)
        .leftJoin(TableName.Project, `${TableName.AppConnection}.projectId`, `${TableName.Project}.id`)
        .where(
          "gatewayId" in target ? `${TableName.AppConnection}.gatewayId` : `${TableName.AppConnection}.gatewayPoolId`,
          "gatewayId" in target ? target.gatewayId : target.gatewayPoolId
        )
        .select(
          knex.ref("id").withSchema(TableName.AppConnection),
          knex.ref("name").withSchema(TableName.AppConnection),
          knex.ref("app").withSchema(TableName.AppConnection),
          knex.ref("projectId").withSchema(TableName.AppConnection),
          knex.ref("name").withSchema(TableName.Project).as("projectName")
        );
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: listByGateway" });
    }
  }

  async countByGateway(
    target: { gatewayId: string } | { gatewayPoolId: string },
    options?: TReadOptions
  ): Promise<number> {
    try {
      const result = await this.connection
        .reader(options)(TableName.AppConnection)
        .where("gatewayId" in target ? { gatewayId: target.gatewayId } : { gatewayPoolId: target.gatewayPoolId })
        .count("id")
        .first();
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: countByGateway" });
    }
  }

  async countConnectionsPerGitHubApp(orgId: string, options?: TReadOptions): Promise<Map<string | null, number>> {
    try {
      const knex = this.connection.reader(options);
      const linkedRows = (await knex(TableName.GitHubAppConnection)
        .join(
          TableName.AppConnection,
          `${TableName.GitHubAppConnection}.appConnectionId`,
          `${TableName.AppConnection}.id`
        )
        .where(`${TableName.AppConnection}.orgId`, orgId)
        .groupBy(`${TableName.GitHubAppConnection}.githubAppId`)
        .select(`${TableName.GitHubAppConnection}.githubAppId`)
        .count(`${TableName.GitHubAppConnection}.id`)) as { githubAppId: string; count: string | number }[];

      const unlinked = await knex(TableName.AppConnection)
        .where(`${TableName.AppConnection}.orgId`, orgId)
        .andWhere(`${TableName.AppConnection}.app`, AppConnectionProvider.GitHub)
        .andWhere(`${TableName.AppConnection}.method`, GitHubConnectionMethod.App)
        .whereNotExists((qb) => {
          void qb
            .select("id")
            .from(TableName.GitHubAppConnection)
            .whereRaw(`"${TableName.GitHubAppConnection}"."appConnectionId" = "${TableName.AppConnection}"."id"`);
        })
        .count("id")
        .first();

      const counts = new Map<string | null, number>(linkedRows.map((row) => [row.githubAppId, toCount(row.count)]));
      counts.set(null, toCount(unlinked?.count));
      return counts;
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: countConnectionsPerGitHubApp" });
    }
  }

  // Connections in a project waiting out its deletion grace period are hidden from the list, so the customer
  // couldn't delete them to free a slot.
  async countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number> {
    try {
      const reader = this.connection.reader(options);
      const result = await reader(TableName.AppConnection)
        .leftJoin(TableName.Project, `${TableName.AppConnection}.projectId`, `${TableName.Project}.id`)
        .whereIn(`${TableName.AppConnection}.orgId`, orgTreeIds(reader, rootOrgId))
        .whereNull(`${TableName.Project}.deleteAfter`)
        .count({ count: `${TableName.AppConnection}.id` })
        .first();
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: countInOrgTree" });
    }
  }

  async countByProject(projectId: string, options?: TReadOptions): Promise<number> {
    try {
      const result = await this.connection
        .reader(options)(TableName.AppConnection)
        .where({ projectId })
        .count({ count: "id" })
        .first();
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: countByProject" });
    }
  }

  // Mirrors the GitHub App out of the encrypted credentials so we can count usage and block app deletes without
  // decrypting, and so the FK catches a create racing that delete. Null = the instance's shared app (no link row).
  async linkGitHubApp(connectionId: string, gitHubAppId: string | null): Promise<void> {
    try {
      const knex = this.connection.writer();
      if (!gitHubAppId) {
        await knex(TableName.GitHubAppConnection).where({ appConnectionId: connectionId }).delete();
        return;
      }
      await knex(TableName.GitHubAppConnection)
        .insert({ appConnectionId: connectionId, githubAppId: gitHubAppId })
        .onConflict("appConnectionId")
        .merge();
    } catch (error) {
      // The app was deleted after the request checked it.
      if (hasPostgresErrorCode(error, DatabaseErrorCode.ForeignKeyViolation)) {
        throw new RuleViolationError({
          message: "The selected GitHub App no longer exists. Please try again.",
          cause: error
        });
      }
      throw new DatabaseError({ error, name: "AppConnection: linkGitHubApp" });
    }
  }
}
