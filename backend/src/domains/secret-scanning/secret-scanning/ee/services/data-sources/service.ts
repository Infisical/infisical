import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError } from "@app/domains/lib/errors";
import {
  AlertPrincipalType,
  type TAlertChannelInput,
  type TAlertLifecycleService,
  type TPreparedAlert
} from "@app/domains/platform/alerting/ce/module";
import type { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import type { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionSecretScanningDataSourceActions,
  ProjectPermissionSub,
  type TProjectsService
} from "@app/domains/platform/projects/ce/module";
import { logger } from "@app/lib/logger";

import { DataSource, type TDataSourceSettingsInput, type TNewDataSourceInput } from "../../models/data-source";
import {
  SECRET_SCANNING_ALERT_NAMES,
  SECRET_SCANNING_DEFAULT_ALERTS,
  SECRET_SCANNING_RESOURCE_TYPE,
  type SecretScanningAlertEvent
} from "../../models/secret-scanning-alert-defaults";
import { DataSourceWebhookChange, type SecretScanningDataSource } from "../../models/secret-scanning-enums";
import type {
  TSecretScanningConnectedDataSource,
  TSecretScanningDataSourceCredentials
} from "../../models/secret-scanning-types";
import type {
  TDataSourceDetails,
  TDataSourceMutexCache,
  TDataSourceStore,
  TProjectWebhookCredentialCipher,
  TResourceStore,
  TScanProviderClients,
  TSecretScanningPermissionService,
  TSecretScanningTransactionRunner,
  TWebhookCredentialCipher
} from "../dependencies";
import { assertSecretScanningOnPlan } from "../helpers/assert-secret-scanning-on-plan";
import type { TDataSourceAccess, TDataSourceRef } from "../helpers/data-source-access";
import { connectDataSource, revealDataSourceConnection, viewDataSource } from "../helpers/data-source-connection";
import { type TDataSourceView, toDataSourceView } from "../helpers/data-source-view";
import { detachFindingsInBatches } from "../helpers/detach-findings";

export type TListDataSourcesInput = {
  actor: TActorContext;
  projectId: string;
  type?: SecretScanningDataSource;
};

export type TGetDataSourceByNameInput = {
  actor: TActorContext;
  projectId: string;
  type: SecretScanningDataSource;
  name: string;
};

export type TNewDataSourceAlert = { eventType: SecretScanningAlertEvent; channels: TAlertChannelInput[] };

export type TCreateDataSourceInput = TNewDataSourceInput & {
  actor: TActorContext;
  // Leave out for the default alerts, which go to the project's admins.
  alerts?: TNewDataSourceAlert[];
};

export type TUpdateDataSourceInput = TDataSourceRef & TDataSourceSettingsInput;

export type TDataSourceWithDetails = TDataSourceView & TDataSourceDetails;

export type TDataSourcesService = {
  listDataSources(input: TListDataSourcesInput): Promise<TDataSourceView[]>;
  listDataSourcesWithDetails(input: TListDataSourcesInput): Promise<TDataSourceWithDetails[]>;
  getDataSourceById(input: TDataSourceRef): Promise<TDataSourceView>;
  getDataSourceByName(input: TGetDataSourceByNameInput): Promise<TDataSourceView>;
  // Resources are not added here: a caller that wants every accessible one adds them after, with addAllResources.
  createDataSource(input: TCreateDataSourceInput): Promise<TDataSourceView>;
  updateDataSource(
    input: TUpdateDataSourceInput
  ): Promise<{ dataSource: TDataSourceView; isDiscoveryNewlyEnabled: boolean }>;
  deleteDataSource(input: TDataSourceRef): Promise<TDataSourceView>;
};

type TSettingsWebhookChange = {
  encryptedCredentials: Buffer | null;
  finalize(): Promise<void>;
  revert(): Promise<void>;
};

export class DataSourcesService implements TDataSourcesService {
  constructor(
    private readonly transactionRunner: TSecretScanningTransactionRunner,
    private readonly dataSourceStore: Pick<
      TDataSourceStore,
      | "findByName"
      | "findByConnectionId"
      | "findByGitHubInstallationId"
      | "listByProjectId"
      | "listWithDetailsByProjectId"
      | "saveSettings"
    >,
    private readonly resourceStore: Pick<TResourceStore, "listByDataSourceId">,
    private readonly dataSourceAccess: TDataSourceAccess,
    private readonly permissionService: TSecretScanningPermissionService,
    private readonly licenseService: Pick<TLicenseService, "getPlan">,
    private readonly projectsService: Pick<TProjectsService, "findProject">,
    private readonly connectionAccessService: Pick<
      TConnectionAccessService,
      "connectForProject" | "reveal" | "findById" | "findByIds"
    >,
    private readonly alertLifecycleService: Pick<
      TAlertLifecycleService,
      "prepareDefaultAlert" | "prepareAlertForNewResource" | "within"
    >,
    private readonly webhookCredentialCipher: TWebhookCredentialCipher,
    private readonly dataSourceMutexCache: TDataSourceMutexCache,
    private readonly providerClients: TScanProviderClients
  ) {}

  async listDataSources({ actor, projectId, type }: TListDataSourcesInput): Promise<TDataSourceView[]> {
    await this.assertCanList(actor, projectId);

    return this.viewMany(await this.dataSourceStore.listByProjectId({ projectId, type }));
  }

  async listDataSourcesWithDetails({
    actor,
    projectId,
    type
  }: TListDataSourcesInput): Promise<TDataSourceWithDetails[]> {
    await this.assertCanList(actor, projectId);

    const found = await this.dataSourceStore.listWithDetailsByProjectId({ projectId, type });
    const detailsById = new Map(found.map(({ dataSource, details }) => [dataSource.id, details]));
    const views = await this.viewMany(found.map(({ dataSource }) => dataSource));

    return views.map((view) => ({ ...view, ...detailsById.get(view.id)! }));
  }

  async getDataSourceById(ref: TDataSourceRef): Promise<TDataSourceView> {
    const dataSource = await this.dataSourceAccess.authorize({
      ...ref,
      action: ProjectPermissionSecretScanningDataSourceActions.Read,
      planAttempt: "access Secret Scanning Data Source"
    });

    return viewDataSource(this.connectionAccessService, dataSource);
  }

  async getDataSourceByName({ actor, projectId, type, name }: TGetDataSourceByNameInput): Promise<TDataSourceView> {
    await assertSecretScanningOnPlan(this.licenseService, {
      orgId: actor.org.id,
      attempt: "access Secret Scanning Data Source"
    });

    const dataSource = await this.dataSourceStore.findByName({ projectId, name });
    if (!dataSource) throw DataSource.notFound({ type, name });

    const permission = await this.permissionService.getSecretScanningPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionSecretScanningDataSourceActions.Read,
      subject: ProjectPermissionSub.SecretScanningDataSources
    });

    dataSource.assertType(type);

    return viewDataSource(this.connectionAccessService, dataSource);
  }

  async createDataSource({ actor, alerts, ...input }: TCreateDataSourceInput): Promise<TDataSourceView> {
    const draft = DataSource.create(input);
    const { projectId } = draft;

    await assertSecretScanningOnPlan(this.licenseService, {
      orgId: actor.org.id,
      attempt: "create Secret Scanning Data Source"
    });
    await this.assertCanCreate(actor, projectId, { isChoosingAlerts: alerts !== undefined });

    const connection = await connectDataSource(this.connectionAccessService, draft, actor);
    DataSource.assertConnectionIsUnused(await this.dataSourceStore.findByConnectionId(connection.id));

    // Outside the transaction, since preparing an alert calls KMS.
    const preparedAlerts = await this.prepareAlerts(draft, actor, alerts);

    const client = this.providerClients[draft.type];
    const installationId = client.getInstallationId?.(connection);
    if (installationId) {
      DataSource.assertInstallationIsUnused(await this.dataSourceStore.findByGitHubInstallationId(installationId));
    }

    const connected = draft.connectedWith(connection);
    const cipher = draft.isWebhookRequired ? await this.webhookCredentialCipher.forProject(projectId) : undefined;
    // Before the transaction, so a slow provider never holds a database connection.
    const credentials = draft.isWebhookRequired
      ? await client.createWebhook({ dataSource: connected, resourceNames: [] })
      : undefined;

    let dataSource: DataSource;
    try {
      const encryptedCredentials = credentials && cipher?.encrypt(credentials);

      dataSource = await this.transactionRunner.run(async ({ stores, tx }) => {
        const inserted = await stores.dataSourceStore.insert(
          draft.completeSetup({ externalId: installationId, encryptedCredentials })
        );

        const alertLifecycle = this.alertLifecycleService.within(tx);
        for (const alert of preparedAlerts) {
          // eslint-disable-next-line no-await-in-loop -- one shared connection, so writes must be serial
          await alertLifecycle.applyPreparedAlert(alert);
        }

        return inserted;
      });
    } catch (error) {
      if (credentials) await this.removeUnsavedWebhook(draft, connected, credentials);
      throw error;
    }

    return toDataSourceView(dataSource, connection);
  }

  updateDataSource({
    actor,
    type,
    dataSourceId,
    ...settings
  }: TUpdateDataSourceInput): Promise<{ dataSource: TDataSourceView; isDiscoveryNewlyEnabled: boolean }> {
    return this.dataSourceMutexCache.runExclusive(dataSourceId, async () => {
      const dataSource = await this.dataSourceAccess.authorize({
        actor,
        type,
        dataSourceId,
        action: ProjectPermissionSecretScanningDataSourceActions.Edit,
        planAttempt: "update Secret Scanning Data Source"
      });
      const connection = await connectDataSource(this.connectionAccessService, dataSource, actor);
      const { next, changes } = dataSource.changeSettings(settings);

      const cipher = await this.webhookCredentialCipher.forProject(dataSource.projectId);
      const webhook = await this.prepareWebhookChange({
        current: dataSource.connectedWith(connection),
        next,
        // A webhook created here has to see the config this update saves.
        nextConnected: next.connectedWith(connection),
        cipher
      });

      let updated: DataSource | null;
      try {
        updated = await this.dataSourceStore.saveSettings(next, {
          ...changes,
          ...(webhook && { encryptedCredentials: webhook.encryptedCredentials })
        });
        if (!updated) throw new Error(`Secret Scanning Data Source with ID "${dataSourceId}" no longer exists`);
      } catch (error) {
        await webhook?.revert();
        throw error;
      }

      await webhook?.finalize();

      return {
        dataSource: toDataSourceView(updated, connection),
        isDiscoveryNewlyEnabled: dataSource.gainedDiscoveryIn(updated)
      };
    });
  }

  deleteDataSource(ref: TDataSourceRef): Promise<TDataSourceView> {
    return this.dataSourceMutexCache.runExclusive(ref.dataSourceId, async () => {
      const dataSource = await this.dataSourceAccess.authorize({
        ...ref,
        action: ProjectPermissionSecretScanningDataSourceActions.Delete,
        planAttempt: "delete Secret Scanning Data Source"
      });
      const { id: dataSourceId, projectId, type, encryptedCredentials } = dataSource;

      const connection = await revealDataSourceConnection(this.connectionAccessService, dataSource);
      if (encryptedCredentials) {
        const cipher = await this.webhookCredentialCipher.forProject(projectId);
        await this.providerClients[type].removeWebhook({
          dataSource: dataSource.connectedWith(connection),
          credentials: cipher.decrypt(encryptedCredentials)
        });
      }

      const scope = { projectId, dataSourceId };
      await detachFindingsInBatches(this.transactionRunner, scope);

      await this.transactionRunner.run(async ({ stores, tx }) => {
        await stores.findingStore.detachResources(scope);
        // Alerts point at their data source without a foreign key, so nothing cascades to them.
        await this.alertLifecycleService
          .within(tx)
          .deleteAlertsForDeletedResource({ resourceType: SECRET_SCANNING_RESOURCE_TYPE, resourceId: dataSourceId });
        await stores.dataSourceStore.deleteById(dataSourceId);
      });

      return toDataSourceView(dataSource, connection);
    });
  }

  private async assertCanList(actor: TActorContext, projectId: string): Promise<void> {
    await assertSecretScanningOnPlan(this.licenseService, {
      orgId: actor.org.id,
      attempt: "access Secret Scanning Data Sources"
    });

    const permission = await this.permissionService.getSecretScanningPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionSecretScanningDataSourceActions.Read,
      subject: ProjectPermissionSub.SecretScanningDataSources
    });
  }

  private async assertCanCreate(
    actor: TActorContext,
    projectId: string,
    { isChoosingAlerts }: { isChoosingAlerts: boolean }
  ): Promise<void> {
    const permission = await this.permissionService.getSecretScanningPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionSecretScanningDataSourceActions.Create,
      subject: ProjectPermissionSub.SecretScanningDataSources
    });

    // Choosing alerts is managing them, which the alert API allows only with edit on data sources.
    if (
      isChoosingAlerts &&
      permission.cannot({
        action: ProjectPermissionSecretScanningDataSourceActions.Edit,
        subject: ProjectPermissionSub.SecretScanningDataSources
      })
    ) {
      throw new PermissionDeniedError({
        message:
          "Choosing alerts while creating a data source requires permission to edit data sources. Leave alerts out to create the default alerts."
      });
    }
  }

  private async prepareAlerts(
    { id: resourceId, projectId }: DataSource,
    actor: TActorContext,
    alerts?: TNewDataSourceAlert[]
  ): Promise<TPreparedAlert[]> {
    const target = { resourceType: SECRET_SCANNING_RESOURCE_TYPE, resourceId, projectId };

    if (alerts) {
      return Promise.all(
        alerts.map(({ eventType, channels }) =>
          this.alertLifecycleService.prepareAlertForNewResource({
            ...target,
            actor,
            eventType,
            name: SECRET_SCANNING_ALERT_NAMES[eventType],
            channels
          })
        )
      );
    }

    const project = await this.projectsService.findProject(projectId);
    if (!project) throw new EntityNotFoundError({ message: `Project with ID '${projectId}' not found` });

    return Promise.all(
      SECRET_SCANNING_DEFAULT_ALERTS.map(({ eventType, name }) =>
        this.alertLifecycleService.prepareDefaultAlert({
          ...target,
          orgId: project.orgId,
          eventType,
          name,
          recipients: [{ principalType: AlertPrincipalType.ProjectAdmins, principalId: projectId }]
        })
      )
    );
  }

  // The provider keeps the webhook when the transaction rolls back.
  private async removeUnsavedWebhook(
    { type, projectId }: DataSource,
    connected: TSecretScanningConnectedDataSource,
    credentials: TSecretScanningDataSourceCredentials
  ): Promise<void> {
    try {
      await this.providerClients[type].removeWebhook({ dataSource: connected, credentials });
    } catch (error) {
      logger.error(
        error,
        `Failed to remove the webhook of a Secret Scanning Data Source that was not created [projectId=${projectId}]`
      );
    }
  }

  // Undefined when the webhook, or having none, still fits the new settings.
  private async prepareWebhookChange({
    current,
    next,
    nextConnected,
    cipher
  }: {
    current: TSecretScanningConnectedDataSource;
    next: DataSource;
    nextConnected: TSecretScanningConnectedDataSource;
    cipher: TProjectWebhookCredentialCipher;
  }): Promise<TSettingsWebhookChange | undefined> {
    const client = this.providerClients[next.type];

    if (next.webhookChange === DataSourceWebhookChange.Create) {
      const resources = await this.resourceStore.listByDataSourceId(next.id);
      const credentials = await client.createWebhook({
        dataSource: nextConnected,
        resourceNames: resources.map(({ name }) => name)
      });
      if (!credentials) return undefined;

      return {
        encryptedCredentials: cipher.encrypt(credentials),
        finalize: async () => {},
        revert: () => client.removeWebhook({ dataSource: nextConnected, credentials })
      };
    }

    if (next.webhookChange === DataSourceWebhookChange.Remove && next.encryptedCredentials) {
      const credentials = cipher.decrypt(next.encryptedCredentials);

      return {
        encryptedCredentials: null,
        // Only once the update is saved, so a rejected update leaves it working.
        finalize: async () => {
          try {
            await client.removeWebhook({ dataSource: current, credentials });
          } catch (error) {
            // The update is saved and the credentials are cleared, so pushes from a leftover webhook are ignored.
            logger.error(
              error,
              `secretScanningV2Service: Failed to remove webhook after update [dataSourceId=${next.id}] [projectId=${next.projectId}]`
            );
          }
        },
        revert: async () => {}
      };
    }

    return undefined;
  }

  // Leaves out one whose connection was deleted since it was read: it is gone too.
  private async viewMany(dataSources: DataSource[]): Promise<TDataSourceView[]> {
    const connections = await this.connectionAccessService.findByIds(
      dataSources.flatMap(({ connectionId }) => connectionId ?? [])
    );
    const connectionById = new Map(connections.map((connection) => [connection.id, connection]));

    return dataSources.flatMap((dataSource) => {
      const connection = dataSource.connectionId && connectionById.get(dataSource.connectionId);
      return connection ? [toDataSourceView(dataSource, connection)] : [];
    });
  }
}
