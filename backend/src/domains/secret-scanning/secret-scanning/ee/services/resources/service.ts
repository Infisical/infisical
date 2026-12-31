import type { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import { ProjectPermissionSecretScanningDataSourceActions } from "@app/domains/platform/projects/ce/module";
import { isUserPrincipal } from "@app/lib/auth/principal";
import { isBadRequestError } from "@app/lib/errors/guards";
import { logger } from "@app/lib/logger";

import type { DataSource } from "../../models/data-source";
import { Resource, type TResourceRecord } from "../../models/resource";
import type { TProviderResource } from "../../models/scanned-resource";
import { SecretScanningScanTrigger } from "../../models/secret-scanning-enums";
import type { TSecretScanningConnectedDataSource } from "../../models/secret-scanning-types";
import type {
  TDataSourceMutexCache,
  TResourceDetails,
  TResourceFilter,
  TResourceStore,
  TScanProviderClients,
  TSecretScanningTransactionRunner,
  TWebhookCredentialCipher
} from "../dependencies";
import type { TDataSourceAccess, TDataSourceRef } from "../helpers/data-source-access";
import { connectDataSource, revealDataSourceConnection } from "../helpers/data-source-connection";
import { detachFindingsInBatches } from "../helpers/detach-findings";
import type { TScanScheduler } from "../helpers/scan-scheduler";

export type TAvailableResource = TProviderResource & { isIncluded: boolean };

export type TAddedResources = { resources: TResourceRecord[]; projectId: string; dataSourceName: string };

export type TResourcesService = {
  listResources(input: TDataSourceRef): Promise<{ resources: TResourceRecord[]; projectId: string }>;
  listResourcesWithDetails(
    input: TDataSourceRef & { filter: TResourceFilter }
  ): Promise<{ resources: (TResourceRecord & TResourceDetails)[]; totalCount: number; projectId: string }>;
  // Everything the data source's connection can see, by name, so a user can pick resources to add.
  listAvailableResources(input: TDataSourceRef): Promise<{ resources: TAvailableResource[]; projectId: string }>;
  // Both return only the resources the data source didn't have, and queue a full scan of them when it scans new
  // resources' history. That scan failing to queue is only logged.
  addResource(input: TDataSourceRef & { resourceName: string }): Promise<TAddedResources>;
  addAllResources(input: TDataSourceRef): Promise<TAddedResources>;
  // Not gated on the plan: a downgraded org must still be able to remove what it added.
  removeResource(
    input: TDataSourceRef & { resourceId: string }
  ): Promise<{ resource: TResourceRecord; projectId: string; dataSourceName: string }>;
};

type TResourceWebhookChange = {
  encryptedCredentials: Buffer;
  finalize(): Promise<void>;
  revert(): Promise<void>;
};

export class ResourcesService implements TResourcesService {
  constructor(
    private readonly transactionRunner: TSecretScanningTransactionRunner,
    private readonly resourceStore: Pick<
      TResourceStore,
      "findInDataSource" | "listByDataSourceId" | "searchWithDetails"
    >,
    private readonly dataSourceAccess: TDataSourceAccess,
    private readonly connectionAccessService: Pick<TConnectionAccessService, "connectForProject" | "reveal">,
    private readonly webhookCredentialCipher: TWebhookCredentialCipher,
    private readonly dataSourceMutexCache: TDataSourceMutexCache,
    private readonly providerClients: TScanProviderClients,
    private readonly scanScheduler: Pick<TScanScheduler, "scheduleFullScans">
  ) {}

  async listResources(ref: TDataSourceRef): Promise<{ resources: TResourceRecord[]; projectId: string }> {
    const { id, projectId } = await this.dataSourceAccess.authorize({
      ...ref,
      action: ProjectPermissionSecretScanningDataSourceActions.ReadResources,
      planAttempt: "access Secret Scanning Resources"
    });

    const resources = await this.resourceStore.listByDataSourceId(id);
    return { resources: resources.map((resource) => resource.toJSON()), projectId };
  }

  async listResourcesWithDetails({ filter, ...ref }: TDataSourceRef & { filter: TResourceFilter }): Promise<{
    resources: (TResourceRecord & TResourceDetails)[];
    totalCount: number;
    projectId: string;
  }> {
    const { id, projectId } = await this.dataSourceAccess.authorize({
      ...ref,
      action: ProjectPermissionSecretScanningDataSourceActions.ReadResources,
      planAttempt: "access Secret Scanning Resources"
    });

    return { ...(await this.resourceStore.searchWithDetails({ dataSourceId: id, filter })), projectId };
  }

  async listAvailableResources(ref: TDataSourceRef): Promise<{ resources: TAvailableResource[]; projectId: string }> {
    const dataSource = await this.dataSourceAccess.authorize({
      ...ref,
      action: ProjectPermissionSecretScanningDataSourceActions.ReadResources
    });
    dataSource.assertResourcesCanBeListed();

    // Lists everything the connection can read, not just this data source's resources, so it needs the same connection
    // access as adding them.
    const connection = await connectDataSource(this.connectionAccessService, dataSource, ref.actor);
    const { id: dataSourceId, projectId } = dataSource;

    let provided: TProviderResource[];
    try {
      provided = await this.providerClients[dataSource.type].listResources(dataSource.connectedWith(connection));
    } catch (error) {
      if (isBadRequestError(error)) throw error;

      logger.error(
        error,
        `secretScanningV2Service: Failed to list available resources [dataSourceId=${dataSourceId}] [projectId=${projectId}]`
      );
      throw dataSource.resourceListingFailed();
    }

    const newResources = new Set(
      Resource.selectNew(await this.resourceStore.listByDataSourceId(dataSourceId), provided)
    );
    const resources = provided
      .map((resource) => ({ ...resource, isIncluded: !newResources.has(resource) }))
      .sort((a, b) => a.name.localeCompare(b.name));

    return { resources, projectId };
  }

  addResource(input: TDataSourceRef & { resourceName: string }): Promise<TAddedResources> {
    return this.dataSourceMutexCache.runExclusive(input.dataSourceId, () => this.addResources(input));
  }

  addAllResources({ actor, type, dataSourceId }: TDataSourceRef): Promise<TAddedResources> {
    return this.dataSourceMutexCache.runExclusive(dataSourceId, () => this.addResources({ actor, type, dataSourceId }));
  }

  removeResource({ resourceId, ...ref }: TDataSourceRef & { resourceId: string }): Promise<{
    resource: TResourceRecord;
    projectId: string;
    dataSourceName: string;
  }> {
    return this.dataSourceMutexCache.runExclusive(ref.dataSourceId, async () => {
      const dataSource = await this.dataSourceAccess.authorize({
        ...ref,
        action: ProjectPermissionSecretScanningDataSourceActions.Edit
      });
      const { id: dataSourceId, projectId } = dataSource;

      const resource = await this.resourceStore.findInDataSource({ dataSourceId, id: resourceId });
      if (!resource) throw Resource.notInDataSource({ resourceId, dataSourceId });

      const webhook = await this.dropResourceWebhook(dataSource, resourceId);

      try {
        const scope = { projectId, resourceIds: [resourceId] };
        await detachFindingsInBatches(this.transactionRunner, scope);

        await this.transactionRunner.run(async ({ stores }) => {
          // First, so the project lock comes before the data source row, as in a data source delete.
          await stores.findingStore.detachResources(scope);

          if (webhook) {
            const { encryptedCredentials } = webhook;
            await stores.dataSourceStore.saveCredentials({ dataSourceId, encryptedCredentials });
          }

          await stores.resourceStore.deleteById(resourceId);
        });
      } catch (error) {
        await webhook?.revert();
        throw error;
      }

      await webhook?.finalize();

      return { resource: resource.toJSON(), projectId, dataSourceName: dataSource.name };
    });
  }

  // Adds one resource by name, or every one the connection can access when no name is given.
  private async addResources({
    resourceName,
    ...ref
  }: TDataSourceRef & { resourceName?: string }): Promise<TAddedResources> {
    const dataSource = await this.dataSourceAccess.authorize({
      ...ref,
      action: ProjectPermissionSecretScanningDataSourceActions.Edit,
      planAttempt: "add Secret Scanning Resources"
    });
    if (resourceName === undefined) dataSource.assertAcceptsAllResources();
    else dataSource.assertAcceptsResources();

    const { id: dataSourceId, projectId, name: dataSourceName } = dataSource;
    const connected = dataSource.connectedWith(
      await connectDataSource(this.connectionAccessService, dataSource, ref.actor)
    );

    const requested = await this.listRequestedResources(dataSource, connected, resourceName);
    const existingResources = await this.resourceStore.listByDataSourceId(dataSourceId);
    const newResources = Resource.selectNew(existingResources, requested);
    if (!newResources.length) return { resources: [], projectId, dataSourceName };

    const webhook = await this.prepareWebhookChange(
      dataSource,
      connected,
      [...existingResources, ...newResources].map(({ name }) => name)
    );

    let addedResources: Resource[];
    try {
      addedResources = await this.transactionRunner.run(async ({ stores }) => {
        if (webhook) {
          const { encryptedCredentials } = webhook;
          await stores.dataSourceStore.saveCredentials({ dataSourceId, encryptedCredentials });
        }

        return stores.resourceStore.upsertMany(
          newResources.map((resource) => Resource.create({ ...resource, dataSourceId }))
        );
      });
    } catch (error) {
      await webhook?.revert();
      throw error;
    }

    await webhook?.finalize();

    if (dataSource.isHistoricalScanEnabled) {
      try {
        await this.scanScheduler.scheduleFullScans({
          dataSourceId,
          trigger: SecretScanningScanTrigger.ResourcesAdded,
          triggeredByUserId: isUserPrincipal(ref.actor.principal) ? ref.actor.principal.id : undefined,
          addedExternalIds: newResources.map(({ externalId }) => externalId)
        });
      } catch (error) {
        // Deliberately non-fatal: the resources are added, and can be scanned from the data source.
        logger.error(
          error,
          `secretScanningV2Service: Failed to queue historical scan of added resources [dataSourceId=${dataSourceId}] [projectId=${projectId}]`
        );
      }
    }

    return { resources: addedResources.map((resource) => resource.toJSON()), projectId, dataSourceName };
  }

  private async listRequestedResources(
    dataSource: DataSource,
    connected: TSecretScanningConnectedDataSource,
    resourceName?: string
  ): Promise<TProviderResource[]> {
    let provided: TProviderResource[];
    try {
      provided = await this.providerClients[dataSource.type].listResources(connected);
    } catch (error) {
      if (isBadRequestError(error)) throw error;

      logger.error(
        error,
        `secretScanningV2Service: Failed to list resources to add [dataSourceId=${dataSource.id}] [projectId=${dataSource.projectId}]`
      );
      throw dataSource.addableResourceListingFailed();
    }

    if (resourceName === undefined) return provided;

    const requested = provided.find(({ name }) => name === resourceName);
    if (!requested) throw dataSource.resourceInaccessible(resourceName);
    return [requested];
  }

  // A disconnected data source can't reach the provider, so its hook is left behind rather than blocking removal.
  private async dropResourceWebhook(
    dataSource: DataSource,
    resourceId: string
  ): Promise<TResourceWebhookChange | undefined> {
    if (dataSource.isDisconnected) return undefined;

    const connection = await revealDataSourceConnection(this.connectionAccessService, dataSource);
    const resources = await this.resourceStore.listByDataSourceId(dataSource.id);

    return this.prepareWebhookChange(
      dataSource,
      dataSource.connectedWith(connection),
      resources.filter(({ id }) => id !== resourceId).map(({ name }) => name)
    );
  }

  // Keeps the webhooks of a provider that hooks each resource (GitLab account scope) in line with the data source's
  // resources. Undefined when nothing changes.
  private async prepareWebhookChange(
    dataSource: DataSource,
    connected: TSecretScanningConnectedDataSource,
    resourceNames: string[]
  ): Promise<TResourceWebhookChange | undefined> {
    const client = this.providerClients[dataSource.type];
    if (!client.updateWebhook || !dataSource.isWebhookRequired) return undefined;

    const cipher = await this.webhookCredentialCipher.forProject(dataSource.projectId);

    if (!dataSource.encryptedCredentials) {
      const credentials = await client.createWebhook({ dataSource: connected, resourceNames });
      if (!credentials) return undefined;

      return {
        encryptedCredentials: cipher.encrypt(credentials),
        finalize: async () => {},
        revert: () => client.removeWebhook({ dataSource: connected, credentials })
      };
    }

    const change = await client.updateWebhook({
      dataSource: connected,
      resourceNames,
      credentials: cipher.decrypt(dataSource.encryptedCredentials)
    });
    if (!change) return undefined;

    return {
      encryptedCredentials: cipher.encrypt(change.credentials),
      finalize: () => change.finalize(),
      revert: () => change.revert()
    };
  }
}
