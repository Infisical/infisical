import { TDbClient } from "@app/db";
import { IdentityAuthMethod } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TransactionRunner, TTransactionRunner } from "@app/domains/lib/transactions";
import { TActorGrantsService, TMembershipService, TRoleService } from "@app/domains/platform/access-control/ce/module";
import { TAlertLifecycleService, TResourceAlertProvider } from "@app/domains/platform/alerting/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import {
  TActorContextService,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";
import { TUserService } from "@app/domains/platform/user-accounts/ce/module";

import { AccessTokenSigner } from "./clients/access-token/signer";
import { AliCloudStsClient } from "./clients/alicloud-sts/client";
import { AwsStsClient } from "./clients/aws-sts/client";
import { AzureIdentityClient } from "./clients/azure/client";
import { GcpIdentityClient } from "./clients/gcp/client";
import { OciIdentityClient } from "./clients/oci/client";
import { AuthMethodTrustedIps } from "./data-access/auth-method-trusted-ips";
import { buildStores } from "./data-access/build-stores";
import { ClientSecretUsageDebounceCache } from "./data-access/client-secret-usage-debounce-cache";
import { CredentialAlertStore } from "./data-access/credential-alert-store";
import { IdentityListingStore } from "./data-access/identity-listing-store";
import { LastLoginDebounceCache } from "./data-access/last-login-debounce-cache";
import { LockoutCache } from "./data-access/lockout-cache";
import { RevocationCache } from "./data-access/revocation-cache";
import { TokenUsesCache } from "./data-access/token-uses-cache";
import { TrustedIpCache } from "./data-access/trusted-ip-cache";
import { AccessTokenService } from "./services/access-tokens/service";
import { IdentityCredentialAlertProvider } from "./services/alert-provider/provider";
import { AliCloudAuthService } from "./services/alicloud-auth/service";
import { AuthMethodAdminService } from "./services/auth-method-admin/service";
import { AwsAuthService } from "./services/aws-auth/service";
import { AzureAuthService } from "./services/azure-auth/service";
import {
  TAccessTokenService,
  TAliCloudAuthService,
  TAuthMethodAdminService,
  TAwsAuthService,
  TAzureAuthService,
  TGcpAuthService,
  TIdentityLoginService,
  TIdentityService,
  TLastLoginDebounceCache,
  TLockoutCache,
  TMachineIdentitiesDependents,
  TMachineIdentitiesStores,
  TOciAuthService,
  TProjectIdentityService,
  TRevocationCache,
  TTokenAuthService,
  TTokenUsesCache,
  TTrustedIpCache,
  TTrustedIpsReaders,
  TUniversalAuthService
} from "./services/dependencies";
import { GcpAuthService } from "./services/gcp-auth/service";
import { IdentityLifecycle } from "./services/helpers/identity-lifecycle";
import { MachineIdentitiesDependents } from "./services/helpers/machine-identities-dependents";
import { IdentityService } from "./services/identities/service";
import { IdentityLoginService } from "./services/identity-login/service";
import { OciAuthService } from "./services/oci-auth/service";
import { ProjectIdentityService } from "./services/project-identities/service";
import { TokenAuthService } from "./services/token-auth/service";
import { UniversalAuthService } from "./services/universal-auth/service";

export * from "./models/access-token";
export { AccessTokenClaims } from "./models/access-token-claims";
export * from "./models/access-token-policy";
export * from "./models/identity";
export * from "./models/lockout-policy";
export * from "./models/revocation-marker";
export {
  IDENTITY_AUTH_METHOD_CHANGED_EVENT,
  IDENTITY_AUTHENTICATION_RESOURCE_TYPE,
  IdentityAuthMethodChange,
  IdentityAuthMethodChangePayloadSchema
} from "./models/identity-events";
export { registerAliCloudAuthRouter } from "./router/alicloud-auth-router";
export { registerAwsAuthRouter } from "./router/aws-auth-router";
export { registerAzureAuthRouter } from "./router/azure-auth-router";
export { registerGcpAuthRouter } from "./router/gcp-auth-router";
export { registerOciAuthRouter } from "./router/oci-auth-router";
export { readClientCertificateHeader } from "./router/client-certificate-header";
export {
  registerIdentityAccessTokenRouter,
  type TIdentityAccessTokenRouterServices
} from "./router/identity-access-token-router";
export { registerIdentityRouter, registerIdentityV2Router } from "./router/identity-router";
export { registerOrgIdentityRouter } from "./router/org-identity-router";
export { registerOrgIdentityMembershipsRouter } from "./router/org-identity-memberships-router";
export { registerProjectIdentityRouter } from "./router/project-identity-router";
export { registerTokenAuthRouter } from "./router/token-auth-router";
export { registerUniversalAuthRouter } from "./router/universal-auth-router";
export type { TIdentityLoginTelemetry, TMachineIdentitiesRouterDeps } from "./router/types";
export {
  AuthTemplateMethod,
  OrgIdentityOrderBy,
  OrgIdentitySearchOrderBy,
  SearchIdentitiesScope
} from "./services/dependencies";
export type {
  TProjectIdentityService,
  TAccessTokenService,
  TAccessTokenTransaction,
  TAliCloudAuthService,
  TAuthMethodAction,
  TAuthMethodAdminService,
  TAuthMethodChange,
  TAuthTemplateLinks,
  TAuthTemplateLinksTransaction,
  TAwsAuthService,
  TAzureAuthService,
  TFolderGrantPermissions,
  TGcpAuthService,
  TIdentityAuthClaims,
  TIdentityAuthRefusal,
  TIdentityLdapClient,
  TIdentityLdapServer,
  TIdentityLdapTlsOptions,
  TIdentityLoginService,
  TIdentityService,
  TIdentityTransaction,
  TIssueAccessTokenInput,
  TIssuedAccessToken,
  TLinkedAuthTemplate,
  TLoginClient,
  TLoginOrg,
  TMachineIdentitiesDependents,
  TManagedIdentity,
  TOciAuthService,
  TTokenAuthService,
  TUniversalAuthService,
  TValidatedAccessToken,
  TVerifiedLogin
} from "./services/dependencies";

export type TMachineIdentitiesConfig = {
  // AUTH_SECRET: signs identity access tokens.
  authSecret: string;
  // MAX_MACHINE_IDENTITY_TOKEN_AGE, in seconds: how long a revocation marker outlives the tokens it can block.
  maxMachineIdentityTokenAgeSeconds: number;
  // LEGACY_IDENTITY_ACCESS_TOKEN_EXPIRATION_ENFORCED_AT: when tokens issued without an exp start counting their age.
  legacyAccessTokenExpirationEnforcedAt: Date;
  // OTEL_TELEMETRY_COLLECTION_ENABLED: whether logins count on the auth attempt counter.
  isTelemetryEnabled: boolean;
  // SALT_ROUNDS: hashes Universal Auth client secrets.
  saltRounds: number;
  // SITE_URL: the identity links in credential expiry alerts.
  siteUrl?: string;
};

// The migrated methods whose store reads their own trusted IPs. A method's reader is one line here.
const trustedIpsReaders = (stores: Omit<TMachineIdentitiesStores, "locks">): TTrustedIpsReaders => ({
  [IdentityAuthMethod.UNIVERSAL_AUTH]: stores.universalAuthStore,
  [IdentityAuthMethod.TOKEN_AUTH]: stores.tokenAuthStore,
  [IdentityAuthMethod.AWS_AUTH]: stores.awsAuthStore,
  [IdentityAuthMethod.GCP_AUTH]: stores.gcpAuthStore,
  [IdentityAuthMethod.AZURE_AUTH]: stores.azureAuthStore,
  [IdentityAuthMethod.ALICLOUD_AUTH]: stores.aliCloudAuthStore,
  [IdentityAuthMethod.OCI_AUTH]: stores.ociAuthStore
});

export type TMachineIdentitiesDeps = {
  db: TDbClient;
  keyStore: TDomainKeyStore;
  membershipService: TMembershipService;
  actorGrantsService: TActorGrantsService;
  orgPermissionService: TOrgPermissionService;
  // Reads the scope org of a token signed before JWTs carried every claim.
  actorContextService: Pick<TActorContextService, "findActorOrg">;
  projectPermissionService: TProjectPermissionService;
  instanceConfigService: TInstanceConfigService;
  licenseService: TLicenseService;
  usageMeteringService: TUsageMeteringService;
  organizationsService: TOrganizationsService;
  alertLifecycleService: TAlertLifecycleService;
  roleService: TRoleService;
  projectsService: TProjectsService;
  userService: Pick<TUserService, "findUser">;
  eventEmitterService: TEventEmitterService;
  config: TMachineIdentitiesConfig;
};

export class MachineIdentitiesModule {
  private readonly dependents = new MachineIdentitiesDependents();

  private started = false;

  readonly identityService: TIdentityService;

  readonly projectIdentityService: TProjectIdentityService;

  readonly identityLoginService: TIdentityLoginService;

  readonly authMethodAdminService: TAuthMethodAdminService;

  readonly universalAuthService: TUniversalAuthService;

  readonly tokenAuthService: TTokenAuthService;

  readonly awsAuthService: TAwsAuthService;

  readonly gcpAuthService: TGcpAuthService;

  readonly azureAuthService: TAzureAuthService;

  readonly aliCloudAuthService: TAliCloudAuthService;

  readonly ociAuthService: TOciAuthService;

  readonly alertProvider: TResourceAlertProvider;

  private readonly stores: Omit<TMachineIdentitiesStores, "locks">;

  private readonly transactionRunner: TTransactionRunner<TMachineIdentitiesStores>;

  private readonly revocationCache: TRevocationCache;

  private readonly tokenUsesCache: TTokenUsesCache;

  private readonly trustedIpCache: TTrustedIpCache;

  private readonly lockoutCache: TLockoutCache;

  private readonly lastLoginDebounceCache: TLastLoginDebounceCache;

  readonly accessTokenService: TAccessTokenService;

  constructor(private readonly deps: TMachineIdentitiesDeps) {
    const connection = poolStoreConnection(deps.db);
    this.stores = buildStores(connection);
    this.transactionRunner = new TransactionRunner<TMachineIdentitiesStores>(deps.db, (trx, locks) => ({
      ...buildStores(singleStoreConnection(trx)),
      locks
    }));
    this.revocationCache = new RevocationCache(deps.keyStore);
    this.tokenUsesCache = new TokenUsesCache(deps.keyStore);
    this.trustedIpCache = new TrustedIpCache(deps.keyStore);
    this.lockoutCache = new LockoutCache(deps.keyStore);
    this.lastLoginDebounceCache = new LastLoginDebounceCache(deps.keyStore);
    this.accessTokenService = new AccessTokenService(
      this.stores.accessTokenStore,
      this.stores.revocationStore,
      new AuthMethodTrustedIps(trustedIpsReaders(this.stores), this.stores.identityStore),
      this.transactionRunner,
      this.revocationCache,
      this.tokenUsesCache,
      this.trustedIpCache,
      new AccessTokenSigner(deps.config.authSecret),
      deps.membershipService,
      deps.actorContextService,
      {
        maxMachineIdentityTokenAgeSeconds: deps.config.maxMachineIdentityTokenAgeSeconds,
        legacyAccessTokenExpirationEnforcedAt: deps.config.legacyAccessTokenExpirationEnforcedAt
      }
    );

    const listingStore = new IdentityListingStore(connection);
    const lifecycle = new IdentityLifecycle({
      transactionRunner: this.transactionRunner,
      membershipService: deps.membershipService,
      accessTokenService: this.accessTokenService,
      alertLifecycleService: deps.alertLifecycleService,
      usageMeteringService: deps.usageMeteringService,
      instanceConfigService: deps.instanceConfigService
    });
    this.identityService = new IdentityService({
      transactionRunner: this.transactionRunner,
      identityStore: this.stores.identityStore,
      listingStore,
      lockoutCache: this.lockoutCache,
      lifecycle,
      membershipService: deps.membershipService,
      orgPermissionService: deps.orgPermissionService,
      folderGrantPermissions: this.dependents.folderGrantPermissions,
      licenseService: deps.licenseService,
      usageMeteringService: deps.usageMeteringService,
      organizationsService: deps.organizationsService,
      accessTokenService: this.accessTokenService
    });
    this.projectIdentityService = new ProjectIdentityService({
      identityStore: this.stores.identityStore,
      listingStore,
      lockoutCache: this.lockoutCache,
      lifecycle,
      membershipService: deps.membershipService,
      folderGrantPermissions: this.dependents.folderGrantPermissions,
      projectPermissionService: deps.projectPermissionService,
      projectMemberPolicy: this.dependents.projectMemberPolicy,
      projectsService: deps.projectsService,
      roleService: deps.roleService,
      licenseService: deps.licenseService
    });

    this.identityLoginService = new IdentityLoginService({
      identityStore: this.stores.identityStore,
      organizationsService: deps.organizationsService,
      membershipService: deps.membershipService,
      lastLoginDebounceCache: this.lastLoginDebounceCache,
      accessTokenService: this.accessTokenService,
      config: { isTelemetryEnabled: deps.config.isTelemetryEnabled }
    });
    this.authMethodAdminService = new AuthMethodAdminService({
      transactionRunner: this.transactionRunner,
      listingStore,
      orgPermissionService: deps.orgPermissionService,
      projectPermissionService: deps.projectPermissionService,
      folderGrantPermissions: this.dependents.folderGrantPermissions,
      actorGrantsService: deps.actorGrantsService,
      instanceConfigService: deps.instanceConfigService,
      licenseService: deps.licenseService,
      eventEmitterService: deps.eventEmitterService,
      accessTokenService: this.accessTokenService
    });
    this.universalAuthService = new UniversalAuthService({
      universalAuthStore: this.stores.universalAuthStore,
      clientSecretStore: this.stores.clientSecretStore,
      clientSecretUsageDebounceCache: new ClientSecretUsageDebounceCache(deps.keyStore),
      lockoutCache: this.lockoutCache,
      identityLoginService: this.identityLoginService,
      authMethodAdminService: this.authMethodAdminService,
      accessTokenService: this.accessTokenService,
      config: { saltRounds: deps.config.saltRounds }
    });
    this.tokenAuthService = new TokenAuthService({
      tokenAuthStore: this.stores.tokenAuthStore,
      accessTokenStore: this.stores.accessTokenStore,
      identityLoginService: this.identityLoginService,
      authMethodAdminService: this.authMethodAdminService,
      accessTokenService: this.accessTokenService,
      config: { maxMachineIdentityTokenAgeSeconds: deps.config.maxMachineIdentityTokenAgeSeconds }
    });
    this.awsAuthService = new AwsAuthService({
      awsAuthStore: this.stores.awsAuthStore,
      awsStsClient: new AwsStsClient(),
      identityLoginService: this.identityLoginService,
      authMethodAdminService: this.authMethodAdminService
    });
    this.gcpAuthService = new GcpAuthService({
      gcpAuthStore: this.stores.gcpAuthStore,
      gcpIdentityClient: new GcpIdentityClient(),
      identityLoginService: this.identityLoginService,
      authMethodAdminService: this.authMethodAdminService
    });
    this.azureAuthService = new AzureAuthService({
      azureAuthStore: this.stores.azureAuthStore,
      azureIdentityClient: new AzureIdentityClient(),
      identityLoginService: this.identityLoginService,
      authMethodAdminService: this.authMethodAdminService
    });
    this.aliCloudAuthService = new AliCloudAuthService({
      aliCloudAuthStore: this.stores.aliCloudAuthStore,
      aliCloudStsClient: new AliCloudStsClient(),
      identityLoginService: this.identityLoginService,
      authMethodAdminService: this.authMethodAdminService
    });
    this.ociAuthService = new OciAuthService({
      ociAuthStore: this.stores.ociAuthStore,
      ociIdentityClient: new OciIdentityClient(),
      identityLoginService: this.identityLoginService,
      authMethodAdminService: this.authMethodAdminService
    });
    this.alertProvider = new IdentityCredentialAlertProvider({
      credentialAlertStore: new CredentialAlertStore(connection),
      listingStore,
      membershipService: deps.membershipService,
      projectsService: deps.projectsService,
      userService: deps.userService,
      orgPermissionService: deps.orgPermissionService,
      projectPermissionService: deps.projectPermissionService,
      config: { siteUrl: deps.config.siteUrl }
    });
  }

  // Secrets is built after this domain, so createDomains hands its folder grants in here, once. start() refuses to run
  // without them.
  register(dependents: TMachineIdentitiesDependents): void {
    this.dependents.register(dependents);
  }

  start(): void {
    if (this.started) throw new Error("Machine Identities was already started");
    this.dependents.assertRegistered();
    this.started = true;
  }

  stop(): void {
    this.started = false;
  }
}
