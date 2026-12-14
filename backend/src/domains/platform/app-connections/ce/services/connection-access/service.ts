import type { TActorContext } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionAppConnectionActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionAppConnectionActions,
  ProjectPermissionSub,
  TProjectPermissionService,
  TProjectsService
} from "@app/domains/platform/projects/ce/module";

import { AppConnection, TAppConnectionRecord } from "../../models/app-connection";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { TAppConnection, TValidateAppConnectionUsageByIdDTO } from "../../models/app-connection-types";
import { TAppConnectionsStores, TAppConnectionStore, TGatewayConnectionSummary } from "../dependencies";
import { decryptAppConnection } from "../helpers/decrypt-app-connection";
import { enterpriseAppCheck } from "../helpers/enterprise-app-check";

type TGatewayTarget = { gatewayId: string } | { gatewayPoolId: string };

/** What another domain's transaction may do with connections. */
export type TConnectionAccessTransaction = {
  findById(id: string): Promise<TAppConnectionRecord | undefined>;
  saveRefreshedCredentials(id: string, encryptedCredentials: Buffer, condition?: { ifCurrent?: Buffer }): Promise<void>;
  // Returns the ids that still exist, each locked against deletion until the transaction ends.
  lockExistingForKeyShare(ids: string[]): Promise<string[]>;
};

export type TConnectionAccessService = {
  // No permission check: for code that already decided the caller may use the connection. Still encrypted.
  findById(id: string, options?: TReadOptions): Promise<TAppConnectionRecord | undefined>;
  findByIds(
    ids: string[],
    filter?: { orgId?: string; provider?: AppConnectionProvider },
    options?: TReadOptions
  ): Promise<TAppConnectionRecord[]>;
  // Stores credentials a provider refreshed. `ifCurrent` writes only while the stored ones are still those read.
  saveRefreshedCredentials(id: string, encryptedCredentials: Buffer, condition?: { ifCurrent?: Buffer }): Promise<void>;
  listByGateway(target: TGatewayTarget): Promise<TGatewayConnectionSummary[]>;
  countByGateway(target: TGatewayTarget): Promise<number>;
  // Decrypts a connection of one of the given providers for an actor who holds Connect on it.
  connect<T extends TAppConnection>(
    provider: AppConnectionProvider | AppConnectionProvider[],
    connectionId: string,
    actor: TActorContext
  ): Promise<T>;
  // As `connect`, and refuses a connection that belongs to another project.
  connectForProject<T extends TAppConnection = TAppConnection>(
    provider: AppConnectionProvider | AppConnectionProvider[],
    usage: TValidateAppConnectionUsageByIdDTO,
    actor: TActorContext
  ): Promise<T>;
  // The organization's and the project's connections of a provider the actor may connect with. Still encrypted.
  listAvailable(
    provider: AppConnectionProvider,
    actor: TActorContext,
    projectId?: string
  ): Promise<TAppConnectionRecord[]>;
  within(tx: TTransaction): TConnectionAccessTransaction;
};

const byName = (a: { name: string }, b: { name: string }) => a.name.toLowerCase().localeCompare(b.name.toLowerCase());

export class ConnectionAccessService implements TConnectionAccessService {
  constructor(
    private readonly appConnectionStore: TAppConnectionStore,
    private readonly transactionRunner: TTransactionRunner<TAppConnectionsStores>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly projectsService: Pick<TProjectsService, "findProject">,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly licenseService: TLicenseService
  ) {}

  async findById(id: string, options?: TReadOptions) {
    const connection = await this.appConnectionStore.findById(id, options);
    return connection?.toJSON();
  }

  async findByIds(
    ids: string[],
    filter?: { orgId?: string; provider?: AppConnectionProvider },
    options?: TReadOptions
  ) {
    const connections = await this.appConnectionStore.findByIds(ids, filter, options);
    return connections.map((connection) => connection.toJSON());
  }

  saveRefreshedCredentials(id: string, encryptedCredentials: Buffer, condition?: { ifCurrent?: Buffer }) {
    return this.appConnectionStore.replaceCredentials(id, encryptedCredentials, condition);
  }

  listByGateway(target: TGatewayTarget) {
    return this.appConnectionStore.listByGateway(target);
  }

  countByGateway(target: TGatewayTarget) {
    return this.appConnectionStore.countByGateway(target);
  }

  async connect<T extends TAppConnection>(
    provider: AppConnectionProvider | AppConnectionProvider[],
    connectionId: string,
    actor: TActorContext
  ): Promise<T> {
    const allowedProviders = Array.isArray(provider) ? provider : [provider];
    const connection = await this.appConnectionStore.findById(connectionId);

    if (!connection?.isVisibleIn(actor.org.id)) {
      throw new EntityNotFoundError({ message: `Could not find App Connection with ID ${connectionId}` });
    }

    await this.assertMayConnect(connection, actor);

    if (!allowedProviders.includes(connection.provider)) {
      throw new RuleViolationError({
        message: `${APP_CONNECTION_NAME_MAP[connection.provider]} Connection with ID ${connectionId} cannot be used to connect to ${allowedProviders
          .map((allowed) => APP_CONNECTION_NAME_MAP[allowed])
          .join(" or ")}`
      });
    }

    await enterpriseAppCheck(
      this.licenseService,
      connection.provider,
      actor.org.id,
      "Failed to connect app due to plan restriction. Upgrade plan to access enterprise app connections."
    );

    const projectType = connection.projectId ? await this.getProjectType(connection.projectId) : undefined;
    const decrypted = await decryptAppConnection(connection.toJSON(), this.kmsDataKeyService);

    return { ...decrypted, projectType } as unknown as T;
  }

  async connectForProject<T extends TAppConnection = TAppConnection>(
    provider: AppConnectionProvider | AppConnectionProvider[],
    { connectionId, projectId }: TValidateAppConnectionUsageByIdDTO,
    actor: TActorContext
  ): Promise<T> {
    const connection = await this.connect<T>(provider, connectionId, actor);

    if (connection.projectId && connection.projectId !== projectId) {
      throw new RuleViolationError({
        message: `You cannot connect project App Connection with ID "${connection.id}" from project with ID "${connection.projectId}" to project with ID "${projectId}"`
      });
    }

    return connection;
  }

  async listAvailable(provider: AppConnectionProvider, actor: TActorContext, projectId?: string) {
    const orgPermission = await this.orgPermissionService.getOrgPermission({ actor });

    let projectConnections: AppConnection[] = [];
    if (projectId) {
      await this.getProjectType(projectId);

      const projectPermission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
      projectPermission.assert({
        action: ProjectPermissionAppConnectionActions.Connect,
        subject: ProjectPermissionSub.AppConnections
      });

      projectConnections = (await this.appConnectionStore.listByProvider({ provider, projectId })).filter(
        (connection) =>
          projectPermission.can({
            action: ProjectPermissionAppConnectionActions.Connect,
            subject: ProjectPermissionSub.AppConnections,
            fields: { connectionId: connection.id }
          })
      );
    }

    const orgConnections = (await this.appConnectionStore.listByProvider({ provider, orgId: actor.org.id })).filter(
      (connection) =>
        orgPermission.can({
          action: OrgPermissionAppConnectionActions.Connect,
          subject: OrgPermissionSubjects.AppConnections,
          fields: { connectionId: connection.id }
        })
    );

    return [...orgConnections, ...projectConnections].map((connection) => connection.toJSON()).sort(byName);
  }

  within(tx: TTransaction): TConnectionAccessTransaction {
    const runner = this.transactionRunner.within(tx);
    return {
      findById: (id) => runner.run(async ({ stores }) => (await stores.appConnectionStore.findById(id))?.toJSON()),
      saveRefreshedCredentials: (id, encryptedCredentials, condition) =>
        runner.run(({ stores }) => stores.appConnectionStore.replaceCredentials(id, encryptedCredentials, condition)),
      lockExistingForKeyShare: (ids) =>
        runner.run(({ stores }) => stores.appConnectionStore.lockExistingForKeyShare(ids))
    };
  }

  private async assertMayConnect(connection: AppConnection, actor: TActorContext) {
    if (connection.projectId) {
      const permission = await this.projectPermissionService.getProjectPermission({
        actor,
        projectId: connection.projectId
      });
      permission.assert({
        action: ProjectPermissionAppConnectionActions.Connect,
        subject: ProjectPermissionSub.AppConnections,
        fields: { connectionId: connection.id }
      });
      return;
    }

    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId: connection.orgId });
    permission.assert({
      action: OrgPermissionAppConnectionActions.Connect,
      subject: OrgPermissionSubjects.AppConnections,
      fields: { connectionId: connection.id }
    });
  }

  private async getProjectType(projectId: string) {
    const project = await this.projectsService.findProject(projectId);
    if (!project) throw new EntityNotFoundError({ message: `Project with ID '${projectId}' not found` });
    return project.type;
  }
}
