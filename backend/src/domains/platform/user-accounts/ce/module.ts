import { TDbClient } from "@app/db";
import { TActorContextBase } from "@app/domains/lib/actor-context";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TDomainCron } from "@app/domains/lib/jobs";
import { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TDomainMailer } from "@app/domains/lib/mail";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TGroupService, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsRootKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  TActorContextService,
  TOrganizationsService,
  TOrgMembershipService,
  TOrgPermissionService,
  TSsoSessionService
} from "@app/domains/platform/organizations/ce/module";
import { CronJobName } from "@app/lib/cron/cron-job";
import { logger } from "@app/lib/logger";

import { BreachedPasswordClient } from "./clients/breached-password/client";
import { CaptchaClient } from "./clients/captcha/client";
import { OtelEmailDispatchMetrics } from "./clients/otel-metrics/client";
import { PylonClient } from "./clients/pylon/client";
import { AccountRecoveryTokenCache } from "./data-access/account-recovery-token-cache";
import { EmailDispatchCache } from "./data-access/email-dispatch-cache";
import { EmailSignupOtpCache } from "./data-access/email-signup-otp-cache";
import { InviteQuotaCache } from "./data-access/invite-quota-cache";
import { MfaChallengeCache } from "./data-access/mfa-challenge-cache";
import { MfaLockoutCache } from "./data-access/mfa-lockout-cache";
import { MfaSessionCache } from "./data-access/mfa-session-cache";
import { OnboardingResponseStore } from "./data-access/onboarding-response-store";
import { OneTimeTokenStore } from "./data-access/one-time-token-store";
import { RecoveryCodeStore } from "./data-access/recovery-code-store";
import { RefreshGraceCache } from "./data-access/refresh-grace-cache";
import { SecretsActivationStore } from "./data-access/secrets-activation-store";
import { SessionStore } from "./data-access/session-store";
import { TotpFactorStore } from "./data-access/totp-factor-store";
import { UserActionStore } from "./data-access/user-action-store";
import { UserAliasStore } from "./data-access/user-alias-store";
import { UserStore } from "./data-access/user-store";
import { WebAuthnCredentialStore } from "./data-access/webauthn-credential-store";
import { CaptchaService, TCaptchaConfig, TCaptchaService } from "./services/captcha/service";
import { CredentialService, TCredentialConfig, TCredentialService } from "./services/credentials/service";
import {
  TEmailChangeStores,
  TEmailDomainOwnership,
  TFederatedAccountStores,
  TInvitationStores,
  TManagedEmailPolicy,
  TMfaLockoutStores,
  TMfaStores,
  TOneTimeTokenStores,
  TSecretsActivationStores,
  TSignupStores,
  TSsoDirectory,
  TSsoEnforcedDomains,
  TUserAccountsDependents,
  TUserActionStores,
  TUserStores
} from "./services/dependencies";
import { EmailChangeService, TEmailChangeService } from "./services/email-change/service";
import { EmailDispatchService, TEmailDispatchConfig, TEmailDispatchService } from "./services/email-dispatch/service";
import { FederatedAccountService, TFederatedAccountService } from "./services/federated-accounts/service";
import { InvitationService, TInvitationConfig, TInvitationService } from "./services/invitations/service";
import { MfaFactorService, TMfaFactorConfig, TMfaFactorService } from "./services/mfa-factors/service";
import { MfaLockoutService, TMfaLockoutService } from "./services/mfa-lockout/service";
import { MfaSessionService, TMfaSessionService } from "./services/mfa-session/service";
import { OneTimeTokenService, TOneTimeTokenConfig, TOneTimeTokenService } from "./services/one-time-tokens/service";
import { OrphanSweepService, TOrphanSweepService } from "./services/orphan-sweep/service";
import { PasskeyService, TPasskeyConfig, TPasskeyService } from "./services/passkeys/service";
import {
  SecretsActivationService,
  TSecretsActivationConfig,
  TSecretsActivationService
} from "./services/secrets-activation/service";
import { ServerAdminService, TServerAdminService } from "./services/server-admins/service";
import { SessionService, TSessionConfig, TSessionService } from "./services/sessions/service";
import { SignInService, TSignInConfig, TSignInService } from "./services/sign-in/service";
import { SignupService, TSignupConfig, TSignupService } from "./services/signup/service";
import { SocialSignInService, TSocialSignInService } from "./services/social-sign-in/service";
import { TUserEngagementService, UserEngagementService } from "./services/user-engagement/service";
import { TUserService, UserService } from "./services/users/service";

export * from "./models/mfa-policy";
export { ORG_SCOPED_USER_ALIAS_TYPES, UserAlias, UserAliasType } from "./models/user-alias";
export * from "./models/mfa-session";
export * from "./models/email-dispatch";
export * from "./models/one-time-token";
export * from "./models/secrets-activation";
export * from "./models/session";
export { isSsoAuthMethod, isSsoSessionIssuedByOrg } from "./models/sso-session-issuer";
export * from "./models/user";
export {
  registerAccountRecoveryRouter,
  registerPasswordRouter,
  registerPasswordV2Router
} from "./router/credential-router";
export {
  registerUserActionRouter,
  registerUserActivationRouter,
  registerUserEngagementRouter,
  registerUserRouter,
  registerUserV2Router
} from "./router/user-router";
export { registerAuthRouter, registerSessionV2Router } from "./router/session-router";
export { registerServerAdminUserRouter } from "./router/server-admin-router";
export type { TServerAdminRouterDeps } from "./router/server-admin-router";
export { registerSignupRouter } from "./router/signup-router";
export type { TSignupOnboardingAnswers, TSignupRouterDeps, TSignupTelemetry } from "./router/signup-router";
export { recordSignInAudits } from "./router/helpers/sign-in-audits";
export type { TSignInAuditDeps } from "./router/helpers/sign-in-audits";
export { registerSignInMfaRouter } from "./router/sign-in-mfa-router";
export type { TSignInMfaRouterDeps } from "./router/sign-in-mfa-router";
export { registerSignInRouter } from "./router/sign-in-router";
export type { TGithubOrgSyncHook, TSignInRouterDeps, TSignInTelemetry } from "./router/sign-in-router";
export { registerMfaSessionRouter, registerUserMfaRouter, registerUserMfaV2Router } from "./router/mfa-router";
export type { TMfaRouterDeps } from "./router/mfa-router";
export type { TSessionRouterDeps } from "./router/session-router";
export type { TUserAccountsRouterDeps } from "./router/user-router";
export type {
  TEmailDomainOwnership,
  TGoogleSsoLogins,
  TManagedEmailPolicy,
  TSsoDirectory,
  TSsoEnforcedDomains,
  TUserAccount,
  TUserAccountsDependents,
  TUserProfile
} from "./services/dependencies";
export type { TMfaFactorService } from "./services/mfa-factors/service";
export type { TMfaLockoutService } from "./services/mfa-lockout/service";
export type { TMfaSessionService } from "./services/mfa-session/service";
export type {
  TAccountAdmission,
  TExternalAccount,
  TExternalAccountRef,
  TExternalAccountResolution,
  TExternalSignIn,
  TFederatedAccountService,
  TOrgMemberAccounts,
  TProviderLink,
  TResolveExternalAccountInput,
  TSignInWithExternalAccountInput
} from "./services/federated-accounts/service";
export { resolveAliasUserIds, resolveAssertedProfileName } from "./models/external-identity";
export { signInAuditsOf, withSignInAudits } from "./services/sign-in/sign-in-audit";
export type { TSocialSignIn, TSocialSignInInput, TSocialSignInService } from "./services/social-sign-in/service";
export type { TCaptchaService } from "./services/captcha/service";
export type { TCredentialService } from "./services/credentials/service";
export type { TEmailChangeService } from "./services/email-change/service";
export type { TEmailDispatchService } from "./services/email-dispatch/service";
export type {
  TInvitationService,
  TInvitationTransaction,
  TInviteLink,
  TResentMembership
} from "./services/invitations/service";
export type { TOneTimeTokenService } from "./services/one-time-tokens/service";
export type { TPasskeyService } from "./services/passkeys/service";
export type { TSecretsActivationService, TSecretsActivationStatus } from "./services/secrets-activation/service";
export type { TServerAdminService } from "./services/server-admins/service";
export type { TSignupConfig, TSignupService, TSignupTransaction } from "./services/signup/service";
export type {
  TAuthenticatedSession,
  TDelegatedTokenClaims,
  TDelegatedTokenSigning,
  TRefreshRotation,
  TSessionService,
  TVerifiedRefreshToken
} from "./services/sessions/service";
export { AuditedSignInRefusal } from "./services/sign-in/service";
export type {
  TIssueProviderSessionInput,
  TIssueUserTokensInput,
  TProviderSession,
  TSignInAudit,
  TSignInConfig,
  TSignInService,
  TUserTokens
} from "./services/sign-in/service";
export type { TUserEngagementService } from "./services/user-engagement/service";
export type { TUserService } from "./services/users/service";
export type { TUserTransaction } from "./services/users/user-transaction";
export { AccountDeletion } from "./models/account-deletion";
export { UserDeletedEventV1 } from "./services/helpers/user-events";
export type { TAccountDeletionRecord, TDeletionOrg } from "./models/account-deletion";

export type TUserAccountsDeps = {
  db: TDbClient;
  keyStore: TDomainKeyStore;
  actorContextService: TActorContextService<TActorContextBase>;
  membershipService: TMembershipService;
  groupService: TGroupService;
  orgPermissionService: TOrgPermissionService;
  organizationsService: TOrganizationsService;
  orgMembershipService: TOrgMembershipService;
  ssoSessionService: TSsoSessionService;
  instanceConfigService: TInstanceConfigService;
  inAppNotificationService: TInAppNotificationService;
  eventEmitterService: TEventEmitterService;
  licenseService: TLicenseService;
  mailer: TDomainMailer;
  managedEmailPolicy: TManagedEmailPolicy;
  emailDomainOwnership: TEmailDomainOwnership;
  ssoEnforcedDomains: TSsoEnforcedDomains;
  secretsActivation: TSecretsActivationConfig;
  sessions: TSessionConfig;
  oneTimeTokens: TOneTimeTokenConfig;
  kmsRootKeyService: TKmsRootKeyService;
  mfa: TMfaFactorConfig & TPasskeyConfig & { siteUrl?: string };
  credentials: TCredentialConfig;
  emailDispatch: TEmailDispatchConfig;
  captcha: TCaptchaConfig;
  signIn: TSignInConfig;
  invitations: TInvitationConfig;
  signup: TSignupConfig;
  cronJob: TDomainCron;
  // A secondary instance runs no crons.
  isSecondaryInstance: boolean;
  // PYLON_API_KEY: wishes are refused without it.
  pylonApiKey?: string;
};

export class UserAccountsModule {
  readonly userService: TUserService;

  readonly secretsActivationService: TSecretsActivationService;

  readonly userEngagementService: TUserEngagementService;

  readonly sessionService: TSessionService;

  readonly oneTimeTokenService: TOneTimeTokenService;

  readonly mfaFactorService: TMfaFactorService;

  readonly passkeyService: TPasskeyService;

  readonly mfaLockoutService: TMfaLockoutService;

  readonly mfaSessionService: TMfaSessionService;

  readonly credentialService: TCredentialService;

  readonly emailChangeService: TEmailChangeService;

  readonly emailDispatchService: TEmailDispatchService;

  readonly captchaService: TCaptchaService;

  readonly signInService: TSignInService;

  readonly federatedAccountService: TFederatedAccountService;

  readonly socialSignInService: TSocialSignInService;

  readonly invitationService: TInvitationService;

  readonly orphanSweepService: TOrphanSweepService;

  readonly signupService: TSignupService;

  readonly serverAdminService: TServerAdminService;

  private readonly cronJob: TDomainCron;

  private readonly isSecondaryInstance: boolean;

  private dependents: TUserAccountsDependents | null = null;

  // For User Accounts EE, which User Federation EE is built on, so it is built before the directory is registered.
  readonly ssoDirectory: TSsoDirectory = {
    managesGroupMemberships: async (orgId) => this.registered().ssoDirectory.managesGroupMemberships(orgId),
    findEmailsRefusedByOidc: async (orgId, emails) =>
      this.registered().ssoDirectory.findEmailsRefusedByOidc(orgId, emails)
  };

  constructor({
    db,
    keyStore,
    actorContextService,
    membershipService,
    groupService,
    orgPermissionService,
    organizationsService,
    orgMembershipService,
    ssoSessionService,
    instanceConfigService,
    inAppNotificationService,
    eventEmitterService,
    licenseService,
    mailer,
    managedEmailPolicy,
    emailDomainOwnership,
    ssoEnforcedDomains,
    secretsActivation,
    sessions,
    oneTimeTokens,
    kmsRootKeyService,
    mfa,
    credentials,
    emailDispatch,
    captcha,
    signIn,
    invitations,
    signup,
    cronJob,
    isSecondaryInstance,
    pylonApiKey
  }: TUserAccountsDeps) {
    this.cronJob = cronJob;
    this.isSecondaryInstance = isSecondaryInstance;
    const connection = poolStoreConnection(db);
    const userStore = new UserStore(connection);
    this.userService = new UserService(
      userStore,
      new UserActionStore(connection),
      new TransactionRunner<TUserActionStores>(db, (trx, locks) => ({
        userActionStore: new UserActionStore(singleStoreConnection(trx)),
        locks
      })),
      membershipService,
      groupService,
      orgPermissionService,
      organizationsService,
      actorContextService,
      ssoSessionService,
      new TransactionRunner<TUserStores>(db, (trx, locks) => ({
        userStore: new UserStore(singleStoreConnection(trx)),
        locks
      })),
      eventEmitterService
    );
    this.secretsActivationService = new SecretsActivationService(
      new TransactionRunner<TSecretsActivationStores>(db, (trx, locks) => ({
        secretsActivationStore: new SecretsActivationStore(singleStoreConnection(trx)),
        locks
      })),
      orgPermissionService,
      organizationsService,
      secretsActivation
    );
    this.userEngagementService = new UserEngagementService(
      userStore,
      organizationsService,
      new PylonClient(pylonApiKey)
    );
    this.sessionService = new SessionService(
      new SessionStore(connection),
      userStore,
      new RefreshGraceCache(keyStore),
      membershipService,
      actorContextService,
      organizationsService,
      sessions
    );
    this.oneTimeTokenService = new OneTimeTokenService(
      new OneTimeTokenStore(connection),
      new TransactionRunner<TOneTimeTokenStores>(db, (trx, locks) => ({
        oneTimeTokenStore: new OneTimeTokenStore(singleStoreConnection(trx)),
        locks
      })),
      new EmailSignupOtpCache(keyStore),
      oneTimeTokens
    );

    const totpFactorStore = new TotpFactorStore(connection);
    const webAuthnCredentialStore = new WebAuthnCredentialStore(connection);
    const recoveryCodeStore = new RecoveryCodeStore(connection);
    const mfaRunner = new TransactionRunner<TMfaStores>(db, (trx, locks) => {
      const trxConnection = singleStoreConnection(trx);
      return {
        userStore: new UserStore(trxConnection),
        totpFactorStore: new TotpFactorStore(trxConnection),
        webAuthnCredentialStore: new WebAuthnCredentialStore(trxConnection),
        recoveryCodeStore: new RecoveryCodeStore(trxConnection),
        locks
      };
    });
    const challengeCache = new MfaChallengeCache(keyStore);
    this.mfaFactorService = new MfaFactorService(
      userStore,
      totpFactorStore,
      webAuthnCredentialStore,
      recoveryCodeStore,
      mfaRunner,
      challengeCache,
      kmsRootKeyService,
      organizationsService,
      mfa
    );
    this.passkeyService = new PasskeyService(
      userStore,
      webAuthnCredentialStore,
      mfaRunner,
      challengeCache,
      this.oneTimeTokenService,
      this.mfaFactorService,
      mfa
    );
    this.mfaLockoutService = new MfaLockoutService(
      new TransactionRunner<TMfaLockoutStores>(db, (trx, locks) => ({
        userStore: new UserStore(singleStoreConnection(trx)),
        locks
      })),
      new MfaLockoutCache(keyStore),
      this.oneTimeTokenService,
      mailer,
      mfa
    );
    this.mfaSessionService = new MfaSessionService(
      userStore,
      new MfaSessionCache(keyStore),
      challengeCache,
      this.oneTimeTokenService,
      this.sessionService,
      mailer,
      this.mfaFactorService,
      this.mfaLockoutService,
      organizationsService
    );
    this.emailDispatchService = new EmailDispatchService(new EmailDispatchCache(keyStore), emailDispatch);
    this.captchaService = new CaptchaService(new CaptchaClient(captcha.secret), captcha);
    this.credentialService = new CredentialService(
      userStore,
      this.oneTimeTokenService,
      this.sessionService,
      membershipService,
      this.emailDispatchService,
      this.captchaService,
      new AccountRecoveryTokenCache(keyStore),
      new BreachedPasswordClient(),
      new OtelEmailDispatchMetrics(),
      mailer,
      credentials
    );
    this.emailChangeService = new EmailChangeService(
      userStore,
      new TransactionRunner<TEmailChangeStores>(db, (trx, locks) => ({
        userStore: new UserStore(singleStoreConnection(trx)),
        userAliasStore: new UserAliasStore(singleStoreConnection(trx)),
        locks
      })),
      this.oneTimeTokenService,
      this.sessionService,
      managedEmailPolicy,
      mailer,
      { isCloud: credentials.isCloud }
    );
    this.signInService = new SignInService(
      userStore,
      this.sessionService,
      this.oneTimeTokenService,
      this.captchaService,
      this.mfaFactorService,
      this.mfaLockoutService,
      membershipService,
      organizationsService,
      actorContextService,
      ssoSessionService,
      orgPermissionService,
      instanceConfigService,
      inAppNotificationService,
      () => this.registered().googleSsoLogins,
      mailer,
      signIn
    );
    this.federatedAccountService = new FederatedAccountService(
      userStore,
      new UserAliasStore(connection),
      new TransactionRunner<TFederatedAccountStores>(db, (trx, locks) => ({
        userStore: new UserStore(singleStoreConnection(trx)),
        userAliasStore: new UserAliasStore(singleStoreConnection(trx)),
        locks
      })),
      orgMembershipService,
      membershipService,
      organizationsService,
      emailDomainOwnership,
      this.oneTimeTokenService,
      this.signInService,
      mailer,
      { isCloud: signIn.isCloud }
    );
    this.socialSignInService = new SocialSignInService(
      this.federatedAccountService,
      instanceConfigService,
      organizationsService,
      membershipService,
      { isCloud: signIn.isCloud }
    );
    this.invitationService = new InvitationService(
      userStore,
      new TransactionRunner<TInvitationStores>(db, (trx, locks) => ({
        userStore: new UserStore(singleStoreConnection(trx)),
        locks
      })),
      new InviteQuotaCache(keyStore),
      orgPermissionService,
      orgMembershipService,
      membershipService,
      organizationsService,
      licenseService,
      instanceConfigService,
      emailDomainOwnership,
      () => this.registered().ssoDirectory,
      this.federatedAccountService,
      this.oneTimeTokenService,
      mailer,
      invitations
    );
    this.orphanSweepService = new OrphanSweepService(userStore);
    this.signupService = new SignupService(
      userStore,
      new UserAliasStore(connection),
      new TransactionRunner<TSignupStores>(db, (trx, locks) => ({
        userStore: new UserStore(singleStoreConnection(trx)),
        userAliasStore: new UserAliasStore(singleStoreConnection(trx)),
        locks
      })),
      new OnboardingResponseStore(connection),
      this.oneTimeTokenService,
      this.emailDispatchService,
      this.captchaService,
      new OtelEmailDispatchMetrics(),
      instanceConfigService,
      ssoEnforcedDomains,
      mailer,
      signup
    );
    this.serverAdminService = new ServerAdminService(userStore, licenseService);
  }

  // User Federation is built after this module, so createDomains hands over what is read from it here, once.
  register(dependents: TUserAccountsDependents): void {
    if (this.dependents) throw new Error("User Accounts' dependents were already registered");
    this.dependents = dependents;
  }

  private registered(): TUserAccountsDependents {
    if (!this.dependents) throw new Error("User Accounts' dependents were never registered");
    return this.dependents;
  }

  start(): void {
    if (!this.dependents) {
      throw new Error(
        "User Accounts' dependents were never registered. Call userAccounts.register in createDomains before userAccounts.start."
      );
    }
    this.cronJob.register({
      name: CronJobName.UserOrphanSweep,
      pattern: "30 4 * * *",
      runHashTtlS: 24 * 60 * 60,
      enabled: !this.isSecondaryInstance,
      handler: async () => {
        const { deleted } = await this.orphanSweepService.sweep();
        logger.info(`cron[${CronJobName.UserOrphanSweep}]: deleted ${deleted} orphaned users`);
      }
    });
  }
}
