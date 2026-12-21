import { ProjectType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";
import type {
  TGatewayAttachService,
  TGatewayConnectionService,
  TGatewayPoolMemberFilter,
  TGatewayReadService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import type { TKmsDataKeyTransaction } from "@app/domains/platform/kms-core/ce/module";
import type { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";

import { AppConnection, TAppConnectionRecord } from "../models/app-connection";
import { AppConnectionProvider } from "../models/app-connection-enums";
import type { TAppConnectionWithFederatedCredential } from "../models/app-connection-federated-credential";
import type { TAppConnection, TAppConnectionConfig, TAppConnectionRaw } from "../models/app-connection-types";
import { AppConnectionCredentialRotationStrategy } from "../models/credential-rotation/app-connection-credential-rotation-enums";
import type {
  TAppConnectionCredentialCredentials,
  TAppConnectionCredentialRotationGeneratedCredential,
  TAppConnectionCredentialRotationStrategyConfig
} from "../models/credential-rotation/app-connection-credential-rotation-types";
import { CredentialRotation } from "../models/credential-rotation/credential-rotation";
import type { GitHubApp, TGitHubAppInstanceType, TRegisteredGitHubApp } from "../models/github-app";
import type { GitHubManifestState } from "../models/github-manifest-state";
import type { ProductConnectionCatalog } from "../models/product-connection-catalog";

export type TCipherPairSource = Pick<TKmsDataKeyTransaction, "createCipherPairWithDataKey">;

export type TConnectionListingFilter = ({ projectId: string } | { orgId: string }) & {
  provider?: AppConnectionProvider;
};

/** What the list endpoints show: the connection, its rotation if it has one, and the project it belongs to. */
export type TAppConnectionListing = {
  connection: AppConnection;
  rotation: CredentialRotation | null;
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

// `ifCredentials` only writes while the stored creds are still the ones the caller read.
export type TSaveCondition = { ifCredentials?: Buffer };

export type TAppConnectionStore = {
  findById(id: string, options?: TReadOptions): Promise<AppConnection | null>;
  findByIds(
    ids: string[],
    filter?: { orgId?: string; provider?: AppConnectionProvider },
    options?: TReadOptions
  ): Promise<AppConnection[]>;
  // With a project, match by project only. Otherwise the org's own connections.
  findByName(
    query: { name: string; orgId: string; projectId?: string },
    options?: TReadOptions
  ): Promise<AppConnection | null>;
  listByProvider(
    filter: { provider: AppConnectionProvider } & ({ projectId: string } | { orgId: string }),
    options?: TReadOptions
  ): Promise<AppConnection[]>;
  // Skips connections whose project is being deleted.
  listWithDetails(filter: TConnectionListingFilter, options?: TReadOptions): Promise<TAppConnectionListing[]>;
  // Both return the stored row since the DB sets the timestamps. `save` writes only the changed fields, and
  // answers null when the connection is gone or the condition no longer holds.
  insert(connection: AppConnection): Promise<AppConnection>;
  save(connection: AppConnection, condition?: TSaveCondition): Promise<AppConnection | null>;
  // Checks deferred FKs right away so an in-use connection fails here. Tx only.
  delete(connection: AppConnection): Promise<AppConnection | null>;
  // Tx only.
  lockForUpdate(id: string): Promise<void>;
  lockExistingForKeyShare(ids: string[]): Promise<string[]>;
  linkGitHubApp(connectionId: string, gitHubAppId: string | null): Promise<void>;
  // Keyed by GitHub App id. The null key counts GitHub App connections with no link, which use the instance's app.
  countConnectionsPerGitHubApp(orgId: string, options?: TReadOptions): Promise<Map<string | null, number>>;
  listByGateway(target: TGatewayTarget, options?: TReadOptions): Promise<TGatewayConnectionSummary[]>;
  countByGateway(target: TGatewayTarget, options?: TReadOptions): Promise<number>;
  // Org- and project-scoped connections across the root org and its sub-orgs, skipping projects being deleted.
  countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number>;
  countByProject(projectId: string, options?: TReadOptions): Promise<number>;
};

export type TConnectionUsageStore = {
  findDevicePostureTemplateNames(connectionId: string, options?: TReadOptions): Promise<string[]>;
  // Both read the primary under the delete's lock. Tx only.
  hasExternalCaValidatingThrough(connectionId: string): Promise<boolean>;
  findPendingCertificateRequestIdsValidatingThrough(connectionId: string, limit: number): Promise<string[]>;
};

// What a rotation run reads from its connection besides the credentials, which it reveals under its lock.
export type TCredentialRotationStore = {
  findByConnectionId(connectionId: string, options?: TReadOptions): Promise<CredentialRotation | null>;
  findByIdWithConnection(
    id: string,
    options?: TReadOptions
  ): Promise<{ rotation: CredentialRotation; connection: AppConnection } | null>;
  // Only connections that still auto rotate.
  listDue(rotateBy: Date, options?: TReadOptions): Promise<CredentialRotation[]>;
  insert(rotation: CredentialRotation): Promise<CredentialRotation>;
  save(rotation: CredentialRotation): Promise<void>;
};

// Caps the jobs running against one connection, and against each host it reaches. Claims expire on their own.
export type TConnectionJobSlotCache = {
  tryClaim(connectionId: string, targetHost?: string): Promise<boolean>;
  release(connectionId: string, targetHost?: string): Promise<void>;
};

export type TGitHubAppStore = {
  findById(id: string, orgId: string, options?: TReadOptions): Promise<GitHubApp | null>;
  // A null projectId looks among the org's own apps only.
  findByName(
    query: { orgId: string; projectId: string | null; name: string },
    options?: TReadOptions
  ): Promise<GitHubApp | null>;
  listByScope(scope: { orgId: string; projectId: string | null }, options?: TReadOptions): Promise<GitHubApp[]>;
  // Tx only.
  lockForUpdate(id: string, orgId: string): Promise<GitHubApp | null>;
  // Null when the scope already has an app with that name, so a racing registration can say what happened on GitHub.
  insertIfNameFree(app: GitHubApp): Promise<GitHubApp | null>;
  // Tx only. Refuses an app a connection still links to.
  delete(app: GitHubApp): Promise<void>;
};

// Single-use manifest state tokens, and a short lock so one name isn't registered twice at once. Claims expire on their own.
export type TGitHubManifestClaimCache = {
  claimState(jti: string, ttlSeconds: number): Promise<boolean>;
  releaseState(jti: string): Promise<void>;
  claimName(scope: { orgId: string; projectId: string | null }, name: string): Promise<boolean>;
  releaseName(scope: { orgId: string; projectId: string | null }, name: string): Promise<void>;
};

// Signs the state a manifest registration carries through GitHub's redirect.
export type TGitHubManifestStateSigner = {
  sign(state: GitHubManifestState): string;
  // Refuses a token that is malformed, expired or signed with another secret.
  verify(token: string): GitHubManifestState;
};

// What GitHub hands back for a manifest code: the app it created and its credentials.
export type TConvertedGitHubAppManifest = TRegisteredGitHubApp & {
  clientSecret: string;
  privateKey: string;
  htmlUrl: string;
};

// GitHub's own field names: the user's browser posts it to GitHub as is.
export type TGitHubAppManifest = {
  name: string;
  url: string;
  redirect_url: string;
  callback_urls: string[];
  description: string;
  public: boolean;
  request_oauth_on_install: boolean;
  default_permissions: Record<string, string>;
  default_events: string[];
};

export type TGitHubAppRegistrationInput = {
  name: string;
  instanceType: TGitHubAppInstanceType;
  githubOrg?: string;
  githubHost?: string;
  siteUrl: string;
};

export type TGitHubAppRegistration = { manifest: TGitHubAppManifest; actionUrl: string };

export type TGitHubAppManifestConversion = {
  code: string;
  host: string | null;
  instanceType: TGitHubAppInstanceType;
  gatewayId: string | null;
  gatewayPoolId: string | null;
  // Only for the failure log, so an operator can tell which registration failed.
  orgId: string;
  projectId: string | null;
};

export type TResolvedGitHubAppCredentials = {
  appId: string;
  slug: string;
  clientId: string;
  clientSecret: string;
  privateKey: string;
  host: string | null;
  // Null for the instance's app, whose type follows its host.
  instanceType: TGitHubAppInstanceType | null;
};

/** Implemented by `services/github-app-credentials/service.ts`. */
export type TGitHubAppCredentialsSource = {
  /**
   * The selected app's credentials, or the instance's app when none is selected. `projectId` is where the use comes
   * from, as in `GitHubApp.assertUsableFrom`.
   */
  resolveCredentials(selection: {
    gitHubAppId?: string | null;
    orgId: string;
    projectId?: string | null;
  }): Promise<TResolvedGitHubAppCredentials>;
};

export type TAppConnectionsStores = {
  appConnectionStore: TAppConnectionStore;
  gitHubAppStore: TGitHubAppStore;
  connectionUsageStore: TConnectionUsageStore;
  credentialRotationStore: TCredentialRotationStore;
  locks: TStoreLocks;
};

/** None of these check permissions, the caller does before attaching. */
export type TGatewayServices = {
  gatewayConnectionService: TGatewayConnectionService;
  gatewayReadService: TGatewayReadService;
  gatewayRoutingService: TGatewayRoutingService;
  gatewayAttachService: TGatewayAttachService;
};

export type TRotationFailureRecipients = { emails: string[]; userIds: string[]; projectName?: string };

/** Declared exceptions (see ../../AGENTS.md). Handed in via `registerLegacyPorts` since they're built after the domains. */
export type TAppConnectionsLegacyPorts = {
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
  // Project admins, or org admins when there's no project.
  findRotationFailureRecipients(scope: {
    orgId: string;
    projectId?: string | null;
  }): Promise<TRotationFailureRecipients>;
};

/** What the products built after this domain tell it. Handed in via `AppConnectionsModule.register`. */
export type TAppConnectionsDependents = {
  productConnectionCatalog: ProductConnectionCatalog;
};

/** Implemented by `clients/connection-provider-registry.ts`. */
export type TConnectionProviderRegistry = {
  listOptions(projectType?: ProjectType): Promise<{ name: string; app: AppConnectionProvider }[]>;
  // Signs in with the creds and returns them in the shape we store.
  validateCredentials(config: TAppConnectionConfig): Promise<TAppConnection["credentials"]>;
  // Undefined when any pool member can serve the method.
  gatewayPoolFilter(
    provider: AppConnectionProvider,
    method: TAppConnection["method"]
  ): { filter: TGatewayPoolMemberFilter; unavailableMessage: string } | undefined;
  // Swaps the creds for ones only Infisical knows and stores them via `save`.
  transitionCredentialsToPlatform(
    config: TAppConnectionConfig,
    save: (credentials: TAppConnection["credentials"]) => Promise<TAppConnectionRecord>
  ): Promise<TAppConnectionRecord>;
  // Adds the values an admin registers to trust a federated connection. Never stored.
  withFederatedCredential(connection: TAppConnection): TAppConnectionWithFederatedCredential;
  // Infisical Cloud only talks to github.com with GitHub App and OAuth credentials.
  assertGitHubHostAllowed(host?: string | null): void;
  buildGitHubAppRegistration(input: TGitHubAppRegistrationInput): TGitHubAppRegistration;
  // Trades the code GitHub hands back after the user creates an app from a manifest for that app's credentials.
  convertGitHubAppManifest(input: TGitHubAppManifestConversion): Promise<TConvertedGitHubAppManifest>;
  // Best effort: failures are logged, never thrown.
  uninstallGitHubAppInstallations(credentials: TResolvedGitHubAppCredentials, gitHubAppId: string): Promise<void>;
};

export type TCredentialRotationIssueInitialCredentials<
  S extends TAppConnectionCredentialRotationStrategyConfig,
  C extends TAppConnectionCredentialRotationGeneratedCredential
> = (
  credentials: Record<string, unknown>,
  rotationInterval: number
) => Promise<{
  strategyConfig: S;
  generatedCredentials: (C | null)[];
  updatedCredentials: Record<string, unknown>;
  postCommitCallback?: () => Promise<void>;
}>;

export type TCredentialRotationCreateCredential<
  S extends TAppConnectionCredentialRotationStrategyConfig,
  C extends TAppConnectionCredentialRotationGeneratedCredential
> = (
  strategyConfig: S,
  credentials: TAppConnectionCredentialCredentials,
  rotationInterval: number,
  activeIndex: number
) => Promise<C>;

export type TCredentialRotationMergeCredentials<C extends TAppConnectionCredentialRotationGeneratedCredential> = (
  currentCredentials: Record<string, unknown>,
  newCredential: C
) => Record<string, unknown>;

export type TCredentialRotationRevokeCredential<
  S extends TAppConnectionCredentialRotationStrategyConfig,
  C extends TAppConnectionCredentialRotationGeneratedCredential
> = (inactiveCredential: C, strategyConfig: S, credentials: TAppConnectionCredentialCredentials) => Promise<void>;

export type TCredentialRotationProviderServices = {
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
};

/** Implemented per strategy in `clients/credential-rotation/`. Mirrors TRotationFactory in secret-rotation-v2. */
export type TCredentialRotationProviderFactory<
  S extends TAppConnectionCredentialRotationStrategyConfig = TAppConnectionCredentialRotationStrategyConfig,
  C extends TAppConnectionCredentialRotationGeneratedCredential = TAppConnectionCredentialRotationGeneratedCredential
> = (
  connection: TAppConnectionRaw,
  services: TCredentialRotationProviderServices
) => {
  issueInitialCredentials: TCredentialRotationIssueInitialCredentials<S, C>;
  createCredential: TCredentialRotationCreateCredential<S, C>;
  mergeCredentials: TCredentialRotationMergeCredentials<C>;
  revokeCredential: TCredentialRotationRevokeCredential<S, C>;
};

export type TCredentialRotationProviders = Record<
  AppConnectionCredentialRotationStrategy,
  TCredentialRotationProviderFactory
>;

/** Provider clients take this instead of a whole service. */
export type TConnectAppConnection = <T extends TAppConnection>(
  app: AppConnectionProvider | AppConnectionProvider[],
  connectionId: string,
  actor: TActorContext
) => Promise<T>;

/** A connection without its ciphertext. `reveal` is the only way to read the credentials. */
export type TAppConnectionSummary = Omit<TAppConnectionRecord, "encryptedCredentials" | "encryptedConfiguration">;

/** A decrypted connection. `credentialsHash` identifies the stored creds without revealing them. */
export type TRevealedAppConnection<T extends TAppConnection = TAppConnection> = T & { credentialsHash: string };

/** `ifCurrentHash` only writes while the stored creds still hash to the `credentialsHash` the caller revealed. */
// Refused as a Buffer so a caller that still encrypts before saving fails to compile instead of storing ciphertext twice.
export type TPlaintextCredentials = TAppConnection["credentials"] & { byteLength?: never };

export type TRefreshedCredentialsCondition = { ifCurrentHash?: string };

/** For creds a provider refreshed, like an OAuth token or rotated secret. */
export type TRefreshedCredentialsWriter = {
  findById(id: string, options?: TReadOptions): Promise<TAppConnectionSummary | undefined>;
  reveal<T extends TAppConnection = TAppConnection>(
    id: string,
    options?: TReadOptions
  ): Promise<TRevealedAppConnection<T> | null>;
  saveRefreshedCredentials(
    id: string,
    credentials: TPlaintextCredentials,
    condition?: TRefreshedCredentialsCondition
  ): Promise<void>;
};
