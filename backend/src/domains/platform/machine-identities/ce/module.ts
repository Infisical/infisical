import { TDbClient } from "@app/db";
import { IdentityAuthMethod } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TransactionRunner, TTransactionRunner } from "@app/domains/lib/transactions";
import { TActorGrantsService, TMembershipService, TRoleService } from "@app/domains/platform/access-control/ce/module";
import { TAlertLifecycleService, TResourceAlertProvider } from "@app/domains/platform/alerting/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import {
  GatewayUsageKind,
  TGatewayAttachService,
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService,
  TGatewayUsageProvider
} from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import {
  TActorContextService,
  TOrganizationsService,
  TOrgIdentityMembershipService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";
import { TUserService } from "@app/domains/platform/user-accounts/ce/module";
import { TClientCertificateHeaderKeys } from "@app/lib/certificates/client-certificate-header";

import { AccessTokenSigner } from "./clients/access-token/signer";
import { AliCloudStsClient } from "./clients/alicloud-sts/client";
import { AwsStsClient } from "./clients/aws-sts/client";
import { AzureIdentityClient } from "./clients/azure/client";
import { GcpIdentityClient } from "./clients/gcp/client";
import { KubernetesClient } from "./clients/kubernetes/client";
import { OciIdentityClient } from "./clients/oci/client";
import { OidcDiscoveryClient } from "./clients/oidc-discovery/client";
import { JwksClient } from "./clients/outbound/jwks-client";
import { OutboundUrlGuard } from "./clients/outbound/url-guard";
import { SpiffeBundleClient } from "./clients/spiffe-bundle/client";
import { AuthMethodTrustedIps } from "./data-access/auth-method-trusted-ips";
import { AuthTemplateLockStore } from "./data-access/auth-template-lock-store";
import { buildStores } from "./data-access/build-stores";
import { ClientSecretUsageDebounceCache } from "./data-access/client-secret-usage-debounce-cache";
import { CredentialAlertStore } from "./data-access/credential-alert-store";
import { IdentityListingStore } from "./data-access/identity-listing-store";
import { KubernetesGatewayUsageStore } from "./data-access/kubernetes-gateway-usage-store";
import { LastLoginDebounceCache } from "./data-access/last-login-debounce-cache";
import { LockoutCache } from "./data-access/lockout-cache";
import { MachineIdentitiesInstanceCountStore } from "./data-access/machine-identities-instance-count-store";
import { RevocationCache } from "./data-access/revocation-cache";
import { SpiffeKidMissCache } from "./data-access/spiffe-kid-miss-cache";
import { TokenUsesCache } from "./data-access/token-uses-cache";
import { TrustedIpCache } from "./data-access/trusted-ip-cache";
import { AccessTokenService } from "./services/access-tokens/service";
import { IdentityCredentialAlertProvider } from "./services/alert-provider/provider";
import { AliCloudAuthService } from "./services/alicloud-auth/service";
import { AuthMethodAdminService } from "./services/auth-method-admin/service";
import { AuthTemplateLinks } from "./services/auth-template-links/service";
import { AwsAuthService } from "./services/aws-auth/service";
import { AzureAuthService } from "./services/azure-auth/service";
import {
  TAccessTokenService,
  TAliCloudAuthService,
  TAuthMethodAdminService,
  TAuthTemplateResolver,
  TAwsAuthService,
  TAzureAuthService,
  TGcpAuthService,
  TIdentityLdapClient,
  TIdentityLoginService,
  TIdentityService,
  TJwtAuthService,
  TKubernetesAuthService,
  TLastLoginDebounceCache,
  TLdapAuthService,
  TLockoutCache,
  TMachineIdentitiesDependents,
  TMachineIdentitiesStores,
  TOciAuthService,
  TOidcAuthService,
  TProjectIdentityService,
  TRevocationCache,
  TSpiffeAuthService,
  TTlsCertAuthService,
  TTokenAuthService,
  TTokenUsesCache,
  TTrustedIpCache,
  TTrustedIpsReaders,
  TUniversalAuthService
} from "./services/dependencies";
import { KubernetesAuthGatewayUsageProvider } from "./services/gateway-usage-provider/provider";
import { GcpAuthService } from "./services/gcp-auth/service";
import { IdentityDirectory } from "./services/helpers/identity-directory";
import { IdentityLifecycle } from "./services/helpers/identity-lifecycle";
import { MachineIdentitiesDependents } from "./services/helpers/machine-identities-dependents";
import { IdentityService } from "./services/identities/service";
import { IdentityLoginService } from "./services/identity-login/service";
import {
  MachineIdentitiesInstanceCountService,
  TMachineIdentitiesInstanceCountService
} from "./services/instance-count/service";
import { JwtAuthService } from "./services/jwt-auth/service";
import { KubernetesAuthService } from "./services/kubernetes-auth/service";
import { LdapAuthService } from "./services/ldap-auth/service";
import { OciAuthService } from "./services/oci-auth/service";
import { OidcAuthService } from "./services/oidc-auth/service";
import { ProjectIdentityService } from "./services/project-identities/service";
import { SpiffeAuthService } from "./services/spiffe-auth/service";
import { TlsCertAuthService } from "./services/tls-cert-auth/service";
import { TokenAuthService } from "./services/token-auth/service";
import { UniversalAuthService } from "./services/universal-auth/service";

export * from "./models/access-token";
export { AccessTokenClaims, type TIdentityAccessTokenJwtPayload } from "./models/access-token-claims";
export * from "./models/access-token-policy";
export * from "./models/identity";
export * from "./models/lockout-policy";
export type { TLdapAllowedField } from "./models/ldap-auth";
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
export { registerJwtAuthRouter } from "./router/jwt-auth-router";
export { registerKubernetesAuthRouter } from "./router/kubernetes-auth-router";
export { registerOidcAuthRouter } from "./router/oidc-auth-router";
export {
  registerIdentityAccessTokenRouter,
  type TIdentityAccessTokenRouterServices
} from "./router/identity-access-token-router";
export { registerIdentityRouter } from "./router/identity-router";
export { registerOrgIdentityRouter } from "./router/org-identity-router";
export { registerProjectIdentityRouter } from "./router/project-identity-router";
export { registerSpiffeAuthRouter } from "./router/spiffe-auth-router";
export { registerLdapAuthRouter } from "./router/ldap-auth-router";
export { registerTlsCertAuthRouter } from "./router/tls-cert-auth-router";
export { registerTokenAuthRouter } from "./router/token-auth-router";
export { registerUniversalAuthRouter } from "./router/universal-auth-router";
export type { TIdentityLoginTelemetry, TMachineIdentitiesRouterDeps } from "./router/types";
export { AuthTemplateMethod } from "./services/dependencies";
export type {
  TProjectIdentityService,
  TAccessTokenService,
  TAvailableIdentity,
  TIdentityMembershipDetails,
  TIdentityMembershipRole,
  TIdentityMembershipScope,
  TIdentityMembershipView,
  TWithLockedAuthMethods,
  TIdentityListingFact,
  TAccessTokenTransaction,
  TAliCloudAuthService,
  TAuthMethodAction,
  TAuthMethodAdminService,
  TAuthMethodChange,
  TAuthTemplateLinks,
  TAuthTemplateLinksTransaction,
  TAuthTemplateResolver,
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
  TJwtAuthService,
  TKubernetesAuthService,
  TIssuedAccessToken,
  TLdapAuthService,
  TLinkedAuthTemplate,
  TLoginClient,
  TLoginOrg,
  TMachineIdentitiesDependents,
  TManagedIdentity,
  TOciAuthService,
  TOidcAuthService,
  TSpiffeAuthService,
  TTlsCertAuthService,
  TTokenAuthService,
  TUniversalAuthService,
  TValidatedAccessToken,
  TVerifiedLogin
} from "./services/dependencies";

export type {
  TMachineIdentitiesInstanceCounts,
  TMachineIdentitiesInstanceCountService
} from "./services/instance-count/service";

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
  // Kubernetes Auth logs each login on Infisical Cloud.
  isCloud: boolean;
  // Where TLS Certificate Auth reads the client certificate a TLS-terminating proxy forwards.
  clientCertificateHeaderKeys: TClientCertificateHeaderKeys;
};

// Every auth method's store reads its own trusted IPs for token validation.
const trustedIpsReaders = (stores: Omit<TMachineIdentitiesStores, "locks">): TTrustedIpsReaders => ({
  [IdentityAuthMethod.UNIVERSAL_AUTH]: stores.universalAuthStore,
  [IdentityAuthMethod.TOKEN_AUTH]: stores.tokenAuthStore,
  [IdentityAuthMethod.AWS_AUTH]: stores.awsAuthStore,
  [IdentityAuthMethod.GCP_AUTH]: stores.gcpAuthStore,
  [IdentityAuthMethod.AZURE_AUTH]: stores.azureAuthStore,
  [IdentityAuthMethod.ALICLOUD_AUTH]: stores.aliCloudAuthStore,
  [IdentityAuthMethod.OCI_AUTH]: stores.ociAuthStore,
  [IdentityAuthMethod.JWT_AUTH]: stores.jwtAuthStore,
  [IdentityAuthMethod.OIDC_AUTH]: stores.oidcAuthStore,
  [IdentityAuthMethod.SPIFFE_AUTH]: stores.spiffeAuthStore,
  [IdentityAuthMethod.KUBERNETES_AUTH]: stores.kubernetesAuthStore,
  [IdentityAuthMethod.TLS_CERT_AUTH]: stores.tlsCertAuthStore,
  [IdentityAuthMethod.LDAP_AUTH]: stores.ldapAuthStore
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
  orgIdentityMembershipService: Pick<TOrgIdentityMembershipService, "assertCanManageIdentity">;
  alertLifecycleService: TAlertLifecycleService;
  roleService: TRoleService;
  projectsService: TProjectsService;
  userService: Pick<TUserService, "findUser">;
  eventEmitterService: TEventEmitterService;
  // Encrypts the secrets method configs hold (CA certificates, keys, reviewer tokens, LDAP bind credentials) under the
  // org's data key.
  kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">;
  // Kubernetes Auth reviews tokens through a gateway or pool and checks the ones a config is attached to.
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayReadService: Pick<TGatewayReadService, "findGatewayById" | "findPoolById">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "pickHealthyGateway" | "runWithPoolFailover">;
  gatewayAttachService: Pick<TGatewayAttachService, "assertIndividualGatewayAllowed">;
  // Binds to an identity's LDAP server, filled by User Federation's LDAP client.
  ldapClient: TIdentityLdapClient;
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

  readonly jwtAuthService: TJwtAuthService;

  readonly oidcAuthService: TOidcAuthService;

  readonly spiffeAuthService: TSpiffeAuthService;

  readonly kubernetesAuthService: TKubernetesAuthService;

  // Registered on Gateway so its delete guard and views see the Kubernetes Auth configs that use a gateway or pool.
  readonly gatewayUsageProvider: TGatewayUsageProvider<GatewayUsageKind.KubernetesAuths>;

  private readonly authTemplateLinks: AuthTemplateLinks;

  readonly tlsCertAuthService: TTlsCertAuthService;

  readonly ldapAuthService: TLdapAuthService;

  readonly alertProvider: TResourceAlertProvider;

  private readonly stores: Omit<TMachineIdentitiesStores, "locks">;

  private readonly transactionRunner: TTransactionRunner<TMachineIdentitiesStores>;

  private readonly revocationCache: TRevocationCache;

  private readonly tokenUsesCache: TTokenUsesCache;

  private readonly trustedIpCache: TTrustedIpCache;

  private readonly lockoutCache: TLockoutCache;

  private readonly lastLoginDebounceCache: TLastLoginDebounceCache;

  readonly accessTokenService: TAccessTokenService;

  readonly clientCertificateHeaderKeys: TClientCertificateHeaderKeys;
  readonly machineIdentitiesInstanceCountService: TMachineIdentitiesInstanceCountService;

  constructor(private readonly deps: TMachineIdentitiesDeps) {
    this.clientCertificateHeaderKeys = deps.config.clientCertificateHeaderKeys;
    const connection = poolStoreConnection(deps.db);
    this.machineIdentitiesInstanceCountService = new MachineIdentitiesInstanceCountService(
      new MachineIdentitiesInstanceCountStore(connection)
    );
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
      new AuthMethodTrustedIps(trustedIpsReaders(this.stores)),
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
    const identityDirectory = new IdentityDirectory({ listingStore, membershipService: deps.membershipService });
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
      identityDirectory,
      lockoutCache: this.lockoutCache,
      lifecycle,
      membershipService: deps.membershipService,
      orgPermissionService: deps.orgPermissionService,
      licenseService: deps.licenseService,
      usageMeteringService: deps.usageMeteringService,
      organizationsService: deps.organizationsService,
      orgIdentityMembershipService: deps.orgIdentityMembershipService,
      accessTokenService: this.accessTokenService
    });
    this.projectIdentityService = new ProjectIdentityService({
      identityStore: this.stores.identityStore,
      identityDirectory,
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
      identityDirectory,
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
      licenseService: deps.licenseService,
      config: { saltRounds: deps.config.saltRounds }
    });
    this.tokenAuthService = new TokenAuthService({
      tokenAuthStore: this.stores.tokenAuthStore,
      accessTokenStore: this.stores.accessTokenStore,
      identityLoginService: this.identityLoginService,
      authMethodAdminService: this.authMethodAdminService,
      accessTokenService: this.accessTokenService,
      licenseService: deps.licenseService,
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
    const outboundUrlGuard = new OutboundUrlGuard();
    const jwksClient = new JwksClient();
    this.jwtAuthService = new JwtAuthService({
      jwtAuthStore: this.stores.jwtAuthStore,
      jwksClient,
      outboundUrlGuard,
      kmsDataKeyService: deps.kmsDataKeyService,
      identityLoginService: this.identityLoginService,
      authMethodAdminService: this.authMethodAdminService
    });
    this.authTemplateLinks = new AuthTemplateLinks({ lockStore: new AuthTemplateLockStore() });
    this.oidcAuthService = new OidcAuthService({
      oidcAuthStore: this.stores.oidcAuthStore,
      oidcDiscoveryClient: new OidcDiscoveryClient(),
      jwksClient,
      outboundUrlGuard,
      authTemplateLinks: this.authTemplateLinks,
      kmsDataKeyService: deps.kmsDataKeyService,
      identityLoginService: this.identityLoginService,
      authMethodAdminService: this.authMethodAdminService
    });
    this.spiffeAuthService = new SpiffeAuthService({
      spiffeAuthStore: this.stores.spiffeAuthStore,
      spiffeBundleClient: new SpiffeBundleClient(),
      spiffeKidMissCache: new SpiffeKidMissCache(deps.keyStore),
      outboundUrlGuard,
      kmsDataKeyService: deps.kmsDataKeyService,
      identityLoginService: this.identityLoginService,
      authMethodAdminService: this.authMethodAdminService
    });
    this.kubernetesAuthService = new KubernetesAuthService({
      kubernetesAuthStore: this.stores.kubernetesAuthStore,
      kubernetesClient: new KubernetesClient(),
      outboundUrlGuard,
      authTemplateLinks: this.authTemplateLinks,
      kmsDataKeyService: deps.kmsDataKeyService,
      licenseService: deps.licenseService,
      orgPermissionService: deps.orgPermissionService,
      gatewayConnectionService: deps.gatewayConnectionService,
      gatewayReadService: deps.gatewayReadService,
      gatewayRoutingService: deps.gatewayRoutingService,
      gatewayAttachService: deps.gatewayAttachService,
      identityLoginService: this.identityLoginService,
      authMethodAdminService: this.authMethodAdminService,
      config: { isCloud: deps.config.isCloud }
    });
    this.gatewayUsageProvider = new KubernetesAuthGatewayUsageProvider(new KubernetesGatewayUsageStore(connection));
    this.tlsCertAuthService = new TlsCertAuthService({
      tlsCertAuthStore: this.stores.tlsCertAuthStore,
      kmsDataKeyService: deps.kmsDataKeyService,
      accessTokenService: this.accessTokenService,
      identityLoginService: this.identityLoginService,
      authMethodAdminService: this.authMethodAdminService
    });
    this.ldapAuthService = new LdapAuthService({
      ldapAuthStore: this.stores.ldapAuthStore,
      identityStore: this.stores.identityStore,
      ldapClient: deps.ldapClient,
      outboundUrlGuard,
      authTemplateLinks: this.authTemplateLinks,
      kmsDataKeyService: deps.kmsDataKeyService,
      licenseService: deps.licenseService,
      lockoutCache: this.lockoutCache,
      identityLoginService: this.identityLoginService,
      authMethodAdminService: this.authMethodAdminService
    });
    this.alertProvider = new IdentityCredentialAlertProvider({
      credentialAlertStore: new CredentialAlertStore(connection),
      identityDirectory,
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

  // The auth templates are EE, so createDomains hands MachineIdentitiesEeModule's reads in once. Without it a
  // templateId is refused as a plan restriction, which is also what an instance without the feature answers.
  registerAuthTemplateResolver(resolver: TAuthTemplateResolver): void {
    this.authTemplateLinks.register(resolver);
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
