import { TAppConnections } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";

import { AppConnection } from "../../models/app-connection";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { TAppConnection } from "../../models/app-connection-types";
import {
  TAppConnectionsStores,
  TAppConnectionStore,
  TAppConnectionSummary,
  TCipherPairSource,
  TConnectionJobSlotCache,
  TGatewayConnectionSummary,
  TPlaintextCredentials,
  TRefreshedCredentialsCondition,
  TRevealedAppConnection
} from "../dependencies";
import { encryptJson, hashEncryptedCredentials } from "../helpers/connection-cipher";
import { ConnectionPermissions, orgConnectionCheck, projectConnectionCheck } from "../helpers/connection-permissions";
import { decryptAppConnection } from "../helpers/decrypt-app-connection";
import { enterpriseAppCheck } from "../helpers/enterprise-app-check";

export type TValidateAppConnectionUsageByIdDTO = {
  connectionId: string;
  projectId: string;
};

type TGatewayTarget = { gatewayId: string } | { gatewayPoolId: string };

/** A connection row another product's query joined in. */
export type TStoredAppConnection = TAppConnections;

/** All another domain's tx gets to do with connections. */
export type TConnectionAccessTransaction = {
  findById(id: string): Promise<TAppConnectionSummary | undefined>;
  reveal<T extends TAppConnection = TAppConnection>(id: string): Promise<TRevealedAppConnection<T> | null>;
  saveRefreshedCredentials(
    id: string,
    credentials: TPlaintextCredentials,
    condition?: TRefreshedCredentialsCondition
  ): Promise<void>;
  // Returns the ids that still exist, locked against deletion until the tx ends.
  lockExistingForKeyShare(ids: string[]): Promise<string[]>;
};

export type TConnectionAccessService = {
  // No permission check, for callers that already checked.
  findById(id: string, options?: TReadOptions): Promise<TAppConnectionSummary | undefined>;
  findByIds(
    ids: string[],
    filter?: { orgId?: string; provider?: AppConnectionProvider },
    options?: TReadOptions
  ): Promise<TAppConnectionSummary[]>;
  // No permission check, for workers and callers that already checked. Decrypted.
  reveal<T extends TAppConnection = TAppConnection>(
    id: string,
    options?: TReadOptions
  ): Promise<TRevealedAppConnection<T> | null>;
  revealMany(
    ids: string[],
    filter?: { orgId?: string; provider?: AppConnectionProvider },
    options?: TReadOptions
  ): Promise<TRevealedAppConnection[]>;
  // Decrypts a row a legacy query joined in (a declared exception in AGENTS.md). Prefer `reveal`.
  revealStored<T extends TAppConnection = TAppConnection>(
    stored: TStoredAppConnection
  ): Promise<TRevealedAppConnection<T>>;
  // For creds a provider refreshed, like an OAuth token or a rotated secret. A deleted connection is a no-op.
  saveRefreshedCredentials(
    id: string,
    credentials: TPlaintextCredentials,
    condition?: TRefreshedCredentialsCondition
  ): Promise<void>;
  listByGateway(target: TGatewayTarget): Promise<TGatewayConnectionSummary[]>;
  countByGateway(target: TGatewayTarget): Promise<number>;
  // Needs Connect permission. Returns it decrypted.
  connect<T extends TAppConnection>(
    provider: AppConnectionProvider | AppConnectionProvider[],
    connectionId: string,
    actor: TActorContext
  ): Promise<T>;
  // Same as `connect`, but refuses a connection from another project.
  connectForProject<T extends TAppConnection = TAppConnection>(
    provider: AppConnectionProvider | AppConnectionProvider[],
    usage: TValidateAppConnectionUsageByIdDTO,
    actor: TActorContext
  ): Promise<T>;
  // Org and project connections the actor can connect with.
  listAvailable(
    provider: AppConnectionProvider,
    actor: TActorContext,
    projectId?: string
  ): Promise<TAppConnectionSummary[]>;
  within(tx: TTransaction): TConnectionAccessTransaction;
  // Refuses with `refusal` when the provider needs a plan with enterprise app connections and the org's lacks it.
  assertProviderOnPlan(provider: AppConnectionProvider, orgId: string, refusal: string): Promise<void>;
  // False when the connection, or the host it targets, already runs as many jobs as it may. Release every claim.
  tryClaimJobSlot(connectionId: string, targetHost?: string): Promise<boolean>;
  releaseJobSlot(connectionId: string, targetHost?: string): Promise<void>;
  // Keeps a claimed slot from expiring under a long job; call it well inside the 15-minute TTL. False when it had
  // already expired, which renewal cannot undo.
  renewJobSlot(connectionId: string, targetHost?: string): Promise<boolean>;
};

const summarize = (connection: AppConnection): TAppConnectionSummary => {
  const { encryptedCredentials, encryptedConfiguration, ...summary } = connection.toJSON();
  return summary;
};

const revealConnection = async <T extends TAppConnection = TAppConnection>(
  connection: AppConnection,
  kmsDataKeyService: TCipherPairSource
) => (await decryptAppConnection(connection.toJSON(), kmsDataKeyService)) as TRevealedAppConnection<T>;

const saveRefreshed = async (
  appConnectionStore: Pick<TAppConnectionStore, "save">,
  kmsDataKeyService: TCipherPairSource,
  connection: AppConnection | null,
  credentials: TPlaintextCredentials,
  { ifCurrentHash }: TRefreshedCredentialsCondition = {}
) => {
  if (!connection) return;
  const readCredentials = connection.encryptedCredentials;
  if (ifCurrentHash && hashEncryptedCredentials(readCredentials) !== ifCurrentHash) return;

  connection.replaceCredentials(await encryptJson(kmsDataKeyService, connection, credentials));
  await appConnectionStore.save(connection, ifCurrentHash ? { ifCredentials: readCredentials } : {});
};

const byName = (a: { name: string }, b: { name: string }) => a.name.toLowerCase().localeCompare(b.name.toLowerCase());

export class ConnectionAccessService implements TConnectionAccessService {
  constructor(
    private readonly appConnectionStore: TAppConnectionStore,
    private readonly transactionRunner: TTransactionRunner<TAppConnectionsStores>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly projectsService: TProjectsService,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly licenseService: TLicenseService,
    private readonly connectionPermissions: ConnectionPermissions,
    private readonly connectionJobSlotCache: TConnectionJobSlotCache
  ) {}

  async findById(id: string, options?: TReadOptions) {
    const connection = await this.appConnectionStore.findById(id, options);
    return connection ? summarize(connection) : undefined;
  }

  async findByIds(
    ids: string[],
    filter?: { orgId?: string; provider?: AppConnectionProvider },
    options?: TReadOptions
  ) {
    const connections = await this.appConnectionStore.findByIds(ids, filter, options);
    return connections.map(summarize);
  }

  async reveal<T extends TAppConnection = TAppConnection>(id: string, options?: TReadOptions) {
    const connection = await this.appConnectionStore.findById(id, options);
    return connection ? revealConnection<T>(connection, this.kmsDataKeyService) : null;
  }

  async revealMany(
    ids: string[],
    filter?: { orgId?: string; provider?: AppConnectionProvider },
    options?: TReadOptions
  ) {
    const connections = await this.appConnectionStore.findByIds(ids, filter, options);
    return Promise.all(connections.map((connection) => revealConnection(connection, this.kmsDataKeyService)));
  }

  async revealStored<T extends TAppConnection = TAppConnection>(stored: TStoredAppConnection) {
    return (await decryptAppConnection(stored, this.kmsDataKeyService)) as TRevealedAppConnection<T>;
  }

  async saveRefreshedCredentials(
    id: string,
    credentials: TPlaintextCredentials,
    condition?: TRefreshedCredentialsCondition
  ) {
    // The primary, so the hash compares against what the compare-and-swap will see.
    const connection = await this.appConnectionStore.findById(id, { readFrom: ReadFrom.Primary });
    await saveRefreshed(this.appConnectionStore, this.kmsDataKeyService, connection, credentials, condition);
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

    await this.connectionPermissions.assert("Connect", connection, actor);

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

    const projectType = connection.projectId
      ? (await this.projectsService.findProject(connection.projectId))?.type
      : undefined;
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
      const project = await this.projectsService.findProject(projectId);
      if (!project) throw new EntityNotFoundError({ message: `Project with ID '${projectId}' not found` });

      const projectPermission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
      projectPermission.assert(projectConnectionCheck("Connect"));

      projectConnections = (await this.appConnectionStore.listByProvider({ provider, projectId })).filter(
        (connection) => projectPermission.can(projectConnectionCheck("Connect", connection.id))
      );
    }

    const orgConnections = (await this.appConnectionStore.listByProvider({ provider, orgId: actor.org.id })).filter(
      (connection) => orgPermission.can(orgConnectionCheck("Connect", connection.id))
    );

    return [...orgConnections, ...projectConnections].map(summarize).sort(byName);
  }

  assertProviderOnPlan(provider: AppConnectionProvider, orgId: string, refusal: string) {
    return enterpriseAppCheck(this.licenseService, provider, orgId, refusal);
  }

  tryClaimJobSlot(connectionId: string, targetHost?: string) {
    return this.connectionJobSlotCache.tryClaim(connectionId, targetHost);
  }

  releaseJobSlot(connectionId: string, targetHost?: string) {
    return this.connectionJobSlotCache.release(connectionId, targetHost);
  }

  renewJobSlot(connectionId: string, targetHost?: string) {
    return this.connectionJobSlotCache.renew(connectionId, targetHost);
  }

  within(tx: TTransaction): TConnectionAccessTransaction {
    const runner = this.transactionRunner.within(tx);
    const txDataKeyService = this.kmsDataKeyService.within(tx);
    return {
      findById: (id) =>
        runner.run(async ({ stores }) => {
          const connection = await stores.appConnectionStore.findById(id);
          return connection ? summarize(connection) : undefined;
        }),
      reveal: <T extends TAppConnection = TAppConnection>(id: string) =>
        runner.run(async ({ stores }) => {
          const connection = await stores.appConnectionStore.findById(id);
          return connection ? revealConnection<T>(connection, txDataKeyService) : null;
        }),
      saveRefreshedCredentials: (id, credentials, condition) =>
        runner.run(async ({ stores }) =>
          saveRefreshed(
            stores.appConnectionStore,
            txDataKeyService,
            await stores.appConnectionStore.findById(id),
            credentials,
            condition
          )
        ),
      lockExistingForKeyShare: (ids) =>
        runner.run(({ stores }) => stores.appConnectionStore.lockExistingForKeyShare(ids))
    };
  }
}
