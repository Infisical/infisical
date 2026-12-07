import {
  TableName,
  TResourceAuthMethods,
  TResourceAwsAuths,
  TResourceGcpAuths,
  TResourceKubernetesAuths
} from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import {
  GcpAuthType,
  KubernetesTokenReviewMode,
  ResourceAuthMethodType,
  TSettableAuthMethod
} from "../../ce/models/auth-method";
import { ResourceType, TResourceRef } from "../../ce/models/resource-ref";
import { ResourceAuthBinding, TAuthConfigRecord } from "../models/resource-auth-binding";
import { TResourceAuthBindingStore } from "../services/dependencies";

// Each resource type has its own nullable FK column on resource_auth_methods.
const RESOURCE_COLUMN = {
  [ResourceType.Gateway]: "gatewayId",
  [ResourceType.Relay]: "relayId",
  [ResourceType.Kmip]: "kmipServerId",
  [ResourceType.AgentVaultProxy]: "agentVaultProxyId"
} as const;

const resourceOf = (row: TResourceAuthMethods): TResourceRef => {
  if (row.gatewayId) return { type: ResourceType.Gateway, id: row.gatewayId };
  if (row.relayId) return { type: ResourceType.Relay, id: row.relayId };
  if (row.agentVaultProxyId) return { type: ResourceType.AgentVaultProxy, id: row.agentVaultProxyId };
  return { type: ResourceType.Kmip, id: row.kmipServerId as string };
};

type TConfigRows = {
  aws: Map<string, TResourceAwsAuths>;
  gcp: Map<string, TResourceGcpAuths>;
  kubernetes: Map<string, TResourceKubernetesAuths>;
};

const configFrom = (method: string, authMethodId: string, rows: TConfigRows): TAuthConfigRecord | null => {
  if (method === ResourceAuthMethodType.Aws) {
    const row = rows.aws.get(authMethodId);
    return row
      ? {
          id: row.id,
          allowedPrincipalArns: row.allowedPrincipalArns,
          allowedAccountIds: row.allowedAccountIds,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt
        }
      : null;
  }
  if (method === ResourceAuthMethodType.Gcp) {
    const row = rows.gcp.get(authMethodId);
    return row
      ? {
          id: row.id,
          type: row.type as GcpAuthType,
          allowedServiceAccounts: row.allowedServiceAccounts,
          allowedProjects: row.allowedProjects,
          allowedZones: row.allowedZones,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt
        }
      : null;
  }
  if (method === ResourceAuthMethodType.Kubernetes) {
    const row = rows.kubernetes.get(authMethodId);
    return row
      ? {
          id: row.id,
          kubernetesHost: row.kubernetesHost ?? null,
          tokenReviewMode: row.tokenReviewMode as KubernetesTokenReviewMode,
          gatewayV2Id: row.gatewayV2Id ?? null,
          gatewayPoolId: row.gatewayPoolId ?? null,
          allowedNamespaces: row.allowedNamespaces,
          allowedNames: row.allowedNames,
          allowedAudience: row.allowedAudience,
          verifyTlsCertificate: row.verifyTlsCertificate,
          encryptedKubernetesCaCertificate: row.encryptedKubernetesCaCertificate ?? null,
          encryptedKubernetesTokenReviewerJwt: row.encryptedKubernetesTokenReviewerJwt ?? null,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt
        }
      : null;
  }
  return null;
};

// The config tables are unique on authMethodId, so a save over the same method overwrites its row in place.
const upsertConfig = async (db: ReturnType<TStoreConnection["writer"]>, binding: ResourceAuthBinding) => {
  const authMethodId = binding.id;
  const { awsConfig, gcpConfig, kubernetesConfig } = binding;
  if (awsConfig) {
    await db(TableName.ResourceAwsAuth)
      .insert({
        authMethodId,
        allowedPrincipalArns: awsConfig.allowedPrincipalArns,
        allowedAccountIds: awsConfig.allowedAccountIds
      })
      .onConflict("authMethodId")
      .merge();
  } else if (gcpConfig) {
    await db(TableName.ResourceGcpAuth)
      .insert({
        authMethodId,
        type: gcpConfig.type,
        allowedServiceAccounts: gcpConfig.allowedServiceAccounts,
        allowedProjects: gcpConfig.allowedProjects,
        allowedZones: gcpConfig.allowedZones
      })
      .onConflict("authMethodId")
      .merge();
  } else if (kubernetesConfig) {
    await db(TableName.ResourceKubernetesAuth)
      .insert({
        authMethodId,
        kubernetesHost: kubernetesConfig.kubernetesHost,
        tokenReviewMode: kubernetesConfig.tokenReviewMode,
        gatewayV2Id: kubernetesConfig.gatewayV2Id,
        gatewayPoolId: kubernetesConfig.gatewayPoolId,
        allowedNamespaces: kubernetesConfig.allowedNamespaces,
        allowedNames: kubernetesConfig.allowedNames,
        allowedAudience: kubernetesConfig.allowedAudience,
        verifyTlsCertificate: kubernetesConfig.verifyTlsCertificate,
        encryptedKubernetesCaCertificate: kubernetesConfig.encryptedKubernetesCaCertificate,
        encryptedKubernetesTokenReviewerJwt: kubernetesConfig.encryptedKubernetesTokenReviewerJwt
      })
      .onConflict("authMethodId")
      .merge();
  }
};

export class ResourceAuthBindingStore implements TResourceAuthBindingStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByResource(resource: TResourceRef, options?: TReadOptions): Promise<ResourceAuthBinding | null> {
    if (!isUuidV4(resource.id)) return null;
    try {
      const row = (await this.connection
        .reader(options)(TableName.ResourceAuthMethod)
        .where({ [RESOURCE_COLUMN[resource.type]]: resource.id })
        .first()) as TResourceAuthMethods | undefined;
      if (!row) return null;
      const [binding] = await this.hydrate([row], options);
      return binding;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindResourceAuthBindingByResource" });
    }
  }

  async findById(id: string, options?: TReadOptions): Promise<ResourceAuthBinding | null> {
    if (!isUuidV4(id)) return null;
    try {
      const row = (await this.connection.reader(options)(TableName.ResourceAuthMethod).where({ id }).first()) as
        | TResourceAuthMethods
        | undefined;
      if (!row) return null;
      const [binding] = await this.hydrate([row], options);
      return binding;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindResourceAuthBindingById" });
    }
  }

  async insert(binding: ResourceAuthBinding): Promise<void> {
    try {
      const db = this.connection.writer();
      await db<TResourceAuthMethods>(TableName.ResourceAuthMethod).insert({
        id: binding.id,
        [RESOURCE_COLUMN[binding.resource.type]]: binding.resource.id,
        method: binding.method,
        createdAt: binding.createdAt,
        updatedAt: binding.updatedAt
      });
      await upsertConfig(db, binding);
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertResourceAuthBinding" });
    }
  }

  async save(binding: ResourceAuthBinding): Promise<void> {
    try {
      const db = this.connection.writer();
      await db<TResourceAuthMethods>(TableName.ResourceAuthMethod)
        .where({ id: binding.id })
        .update({ method: binding.method, updatedAt: binding.updatedAt });

      const configTables = [
        [ResourceAuthMethodType.Aws, TableName.ResourceAwsAuth],
        [ResourceAuthMethodType.Gcp, TableName.ResourceGcpAuth],
        [ResourceAuthMethodType.Kubernetes, TableName.ResourceKubernetesAuth]
      ] as const;
      for (const [method, table] of configTables) {
        if (method !== binding.method) {
          // eslint-disable-next-line no-await-in-loop
          await db(table).where({ authMethodId: binding.id }).delete();
        }
      }
      await upsertConfig(db, binding);
    } catch (error) {
      throw new DatabaseError({ error, name: "SaveResourceAuthBinding" });
    }
  }

  async listKubernetesReviewers(
    through: { gatewayId: string } | { gatewayPoolId: string },
    options?: TReadOptions
  ): Promise<ResourceAuthBinding[]> {
    const throughId = "gatewayId" in through ? through.gatewayId : through.gatewayPoolId;
    if (!isUuidV4(throughId)) return [];
    try {
      const filter =
        "gatewayId" in through ? { gatewayV2Id: through.gatewayId } : { gatewayPoolId: through.gatewayPoolId };
      const configs = (await this.connection
        .reader(options)(TableName.ResourceKubernetesAuth)
        .where(filter)) as TResourceKubernetesAuths[];
      if (!configs.length) return [];
      const rows = (await this.connection
        .reader(options)(TableName.ResourceAuthMethod)
        .whereIn(
          "id",
          configs.map((config) => config.authMethodId)
        )
        .where({ method: ResourceAuthMethodType.Kubernetes })) as TResourceAuthMethods[];
      return await this.hydrate(rows, options);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListKubernetesReviewerBindings" });
    }
  }

  private async hydrate(rows: TResourceAuthMethods[], options?: TReadOptions): Promise<ResourceAuthBinding[]> {
    const db = this.connection.reader(options);
    // Only the table of each binding's own method can hold its config, so a token binding reads none.
    const idsFor = (method: ResourceAuthMethodType) => rows.filter((row) => row.method === method).map((row) => row.id);
    const readConfigs = <T>(table: TableName, ids: string[]): Promise<T[]> =>
      ids.length ? (db(table).whereIn("authMethodId", ids) as Promise<T[]>) : Promise.resolve([]);
    const [aws, gcp, kubernetes] = await Promise.all([
      readConfigs<TResourceAwsAuths>(TableName.ResourceAwsAuth, idsFor(ResourceAuthMethodType.Aws)),
      readConfigs<TResourceGcpAuths>(TableName.ResourceGcpAuth, idsFor(ResourceAuthMethodType.Gcp)),
      readConfigs<TResourceKubernetesAuths>(TableName.ResourceKubernetesAuth, idsFor(ResourceAuthMethodType.Kubernetes))
    ]);
    const configRows: TConfigRows = {
      aws: new Map(aws.map((row) => [row.authMethodId, row])),
      gcp: new Map(gcp.map((row) => [row.authMethodId, row])),
      kubernetes: new Map(kubernetes.map((row) => [row.authMethodId, row]))
    };
    return rows.map((row) =>
      ResourceAuthBinding.restore({
        id: row.id,
        resource: resourceOf(row),
        method: row.method as TSettableAuthMethod,
        config: configFrom(row.method, row.id, configRows),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt
      })
    );
  }
}
