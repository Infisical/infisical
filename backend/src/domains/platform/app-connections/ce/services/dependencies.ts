import {
  ProjectType,
  TAppConnectionCredentialRotations,
  TAppConnectionCredentialRotationsInsert,
  TAppConnectionCredentialRotationsUpdate
} from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";
import type { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import type { TGatewayPoolMemberFilter } from "@app/ee/services/gateway-pool/gateway-pool-types";
import type { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import type { TGitHubAppDALFactory } from "@app/services/github-app/github-app-dal";
import type { TIdentityUaDALFactory } from "@app/services/identity-ua/identity-ua-dal";
import type { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";

import { AppConnection, TAppConnectionRecord } from "../models/app-connection";
import { AppConnectionProvider } from "../models/app-connection-enums";
import type { TAppConnectionWithFederatedCredential } from "../models/app-connection-federated-credential";
import type { TAppConnection, TAppConnectionConfig } from "../models/app-connection-types";
import { TConnectionUsageRows } from "../models/connection-usage";
import {
  AppConnectionCredentialRotationStatus,
  AppConnectionCredentialRotationStrategy
} from "../models/credential-rotation/app-connection-credential-rotation-enums";
import type { TCredentialRotationProviderFactory } from "../models/credential-rotation/app-connection-credential-rotation-types";
import type { ProductConnectionCatalog } from "../models/product-connection-catalog";

export type TConnectionListingFilter = ({ projectId: string } | { orgId: string }) & {
  provider?: AppConnectionProvider;
};

/** A connection as the list endpoints return it: with its project and its rotation schedule, still encrypted. */
export type TAppConnectionListing = TAppConnectionRecord & {
  rotation?: {
    rotationInterval: number;
    nextRotationAt?: Date | null;
    encryptedLastRotationMessage?: Buffer | null;
    rotationStatus: AppConnectionCredentialRotationStatus;
    rotateAtUtc: { hours: number; minutes: number };
  };
  project: { id: string; name: string; type: string; slug: string } | null;
};

export type TGatewayConnectionSummary = {
  id: string;
  name: string;
  app: string;
  projectId: string | null;
  projectName: string | null;
};

type TGatewayTarget = { gatewayId: string } | { gatewayPoolId: string };

export type TAppConnectionStore = {
  findById(id: string, options?: TReadOptions): Promise<AppConnection | null>;
  findByIds(
    ids: string[],
    filter?: { orgId?: string; provider?: AppConnectionProvider },
    options?: TReadOptions
  ): Promise<AppConnection[]>;
  // With a project, matches by project alone; otherwise matches the organization's own connections.
  findByName(
    query: { name: string; orgId: string; projectId?: string },
    options?: TReadOptions
  ): Promise<AppConnection | null>;
  listByProvider(
    filter: { provider: AppConnectionProvider } & ({ projectId: string } | { orgId: string }),
    options?: TReadOptions
  ): Promise<AppConnection[]>;
  // Leaves out connections whose project is being deleted.
  listWithDetails(filter: TConnectionListingFilter, options?: TReadOptions): Promise<TAppConnectionListing[]>;
  // Both return the stored row, since the database sets the timestamps.
  insert(connection: AppConnection): Promise<AppConnection>;
  save(connection: AppConnection): Promise<AppConnection | null>;
  // `ifCurrent` writes only while the stored credentials are still the ones the caller read.
  replaceCredentials(id: string, encryptedCredentials: Buffer, condition?: { ifCurrent?: Buffer }): Promise<void>;
  setAutoRotation(id: string, isAutoRotationEnabled: boolean): Promise<void>;
  // Checks deferred foreign keys right away, so a connection still in use fails here. Only inside a transaction.
  delete(connection: AppConnection): Promise<AppConnection | null>;
  // Row locks. Only inside a transaction.
  lockForUpdate(id: string): Promise<void>;
  lockExistingForKeyShare(ids: string[]): Promise<string[]>;
  linkGitHubApp(connectionId: string, gitHubAppId: string | null): Promise<void>;
  listByGateway(target: TGatewayTarget, options?: TReadOptions): Promise<TGatewayConnectionSummary[]>;
  countByGateway(target: TGatewayTarget, options?: TReadOptions): Promise<number>;
};

export type TConnectionUsageStore = {
  findUsage(connectionId: string, options?: TReadOptions): Promise<TConnectionUsageRows>;
  findDevicePostureTemplateNames(connectionId: string, options?: TReadOptions): Promise<string[]>;
  // Both read the primary, under the lock the delete holds. Only inside a transaction.
  hasExternalCaValidatingThrough(connectionId: string): Promise<boolean>;
  findPendingCertificateRequestIdsValidatingThrough(connectionId: string, limit: number): Promise<string[]>;
};

export type TCredentialRotationRecord = TAppConnectionCredentialRotations;

export type TCredentialRotationWithConnection = TCredentialRotationRecord & {
  orgId: string;
  connectionName: string;
  connectionApp: string;
  connectionMethod: string;
  connectionEncryptedCredentials: Buffer;
  isAutoRotationEnabled: boolean;
};

export type TCredentialRotationStore = {
  findByConnectionId(connectionId: string, options?: TReadOptions): Promise<TCredentialRotationRecord | null>;
  findByIdWithConnection(id: string, options?: TReadOptions): Promise<TCredentialRotationWithConnection | null>;
  // Rotations of connections that still rotate automatically and are due by `rotateBy`.
  listDue(rotateBy: Date, options?: TReadOptions): Promise<(TCredentialRotationRecord & { orgId: string })[]>;
  insert(rotation: TAppConnectionCredentialRotationsInsert): Promise<TCredentialRotationRecord>;
  update(id: string, changes: TAppConnectionCredentialRotationsUpdate): Promise<void>;
};

export type TAppConnectionsStores = {
  appConnectionStore: TAppConnectionStore;
  connectionUsageStore: TConnectionUsageStore;
  credentialRotationStore: TCredentialRotationStore;
  locks: TStoreLocks;
};

/**
 * What this domain still takes from code outside the domains. Each is a declared exception (see ../../AGENTS.md)
 * and arrives through `AppConnectionsModule.registerLegacyPorts`, because those services are built after the domains.
 * Remove this one by 2027-06-30: the gateway services become a domain and the port becomes that domain's module.
 */
export type TGatewayConnector = {
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId" | "getGatewayById">;
  gatewayPoolService: Pick<
    TGatewayPoolServiceFactory,
    "resolveAttachableGatewayFromPool" | "resolveEffectiveGatewayId" | "runWithPoolFailover"
  >;
  // Refuses with a not-found error when the organization has no such gateway, or may not attach it directly.
  assertGatewayAttachable(query: { gatewayId: string; orgId: string }): Promise<void>;
};

export type TRotationFailureRecipients = { emails: string[]; userIds: string[]; projectName?: string };

export type TAppConnectionsLegacyPorts = {
  gateway: TGatewayConnector;
  gitHubAppDAL: Pick<TGitHubAppDALFactory, "findOne">;
  identityUaDAL: Pick<TIdentityUaDALFactory, "findOne">;
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
  // The admins of the connection's project, or of its organization when it has no project.
  findRotationFailureRecipients(scope: {
    orgId: string;
    projectId?: string | null;
  }): Promise<TRotationFailureRecipients>;
  productConnectionCatalog: ProductConnectionCatalog;
};

/**
 * What the core services ask of the providers, whichever provider the connection is for.
 * `clients/connection-provider-registry.ts` implements it.
 */
export type TConnectionProviderRegistry = {
  listOptions(projectType?: ProjectType): Promise<{ name: string; app: AppConnectionProvider }[]>;
  // Signs in to the provider with the credentials and returns them in the form to store.
  validateCredentials(config: TAppConnectionConfig, actorId: string): Promise<TAppConnection["credentials"]>;
  // Narrows a gateway pool to the members that can serve the connection's method. Undefined when any member can.
  gatewayPoolFilter(
    provider: AppConnectionProvider,
    method: TAppConnection["method"]
  ): { filter: TGatewayPoolMemberFilter; unavailableMessage: string } | undefined;
  // Has the provider replace the credentials with ones only Infisical knows, and stores those through `save`.
  transitionCredentialsToPlatform(
    config: TAppConnectionConfig,
    save: (credentials: TAppConnection["credentials"]) => Promise<TAppConnectionRecord>
  ): Promise<TAppConnectionRecord>;
  // Adds the values an admin registers with the provider to trust a federated connection. They are never stored.
  withFederatedCredential(connection: TAppConnection): TAppConnectionWithFederatedCredential;
};

/** The code that rotates a credential at its provider, one per strategy. */
export type TCredentialRotationProviders = Record<
  AppConnectionCredentialRotationStrategy,
  TCredentialRotationProviderFactory
>;

/** Decrypts a connection for an actor allowed to connect with it. Provider clients take it instead of a service. */
export type TConnectAppConnection = <T extends TAppConnection>(
  app: AppConnectionProvider | AppConnectionProvider[],
  connectionId: string,
  actor: TActorContext
) => Promise<T>;

/** Stores credentials a provider refreshed (an OAuth token, a rotated secret) on a connection that already exists. */
export type TRefreshedCredentialsWriter = {
  findById(id: string, options?: TReadOptions): Promise<TAppConnectionRecord | undefined>;
  saveRefreshedCredentials(id: string, encryptedCredentials: Buffer, condition?: { ifCurrent?: Buffer }): Promise<void>;
};
