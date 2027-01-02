import { TDbClient } from "@app/db";
import { TActorContextBase } from "@app/domains/lib/actor-context";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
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
  TOrgPermissionService,
  TSsoSessionService
} from "@app/domains/platform/organizations/ce/module";

import { BreachedPasswordClient } from "./clients/breached-password/client";
import { CaptchaClient } from "./clients/captcha/client";
import { OtelEmailDispatchMetrics } from "./clients/otel-metrics/client";
import { PylonClient } from "./clients/pylon/client";
import { AccountRecoveryTokenCache } from "./data-access/account-recovery-token-cache";
import { EmailDispatchCache } from "./data-access/email-dispatch-cache";
import { EmailSignupOtpCache } from "./data-access/email-signup-otp-cache";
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
import { UserAccountsInstanceCountStore } from "./data-access/user-accounts-instance-count-store";
import { UserActionStore } from "./data-access/user-action-store";
import { UserAliasStore } from "./data-access/user-alias-store";
import { UserStore } from "./data-access/user-store";
import { WebAuthnCredentialStore } from "./data-access/webauthn-credential-store";
import { AccountDeletionService, TAccountDeletionService } from "./services/account-deletion/service";
import { CaptchaService, TCaptchaConfig, TCaptchaService } from "./services/captcha/service";
import { CredentialService, TCredentialConfig, TCredentialService } from "./services/credentials/service";
import {
  TEmailChangeStores,
  TEmailDomainOwnership,
  TFederatedAccountStores,
  TManagedEmailPolicy,
  TMfaLockoutStores,
  TMfaStores,
  TOneTimeTokenStores,
  TSecretsActivationStores,
  TSessionStores,
  TSignupStores,
  TSsoEnforcedDomains,
  TUserAccountsDependents,
  TUserActionStores,
  TUserStores
} from "./services/dependencies";
import { EmailChangeService, TEmailChangeService } from "./services/email-change/service";
import { EmailDispatchService, TEmailDispatchConfig, TEmailDispatchService } from "./services/email-dispatch/service";
import { FederatedAccountService, TFederatedAccountService } from "./services/federated-accounts/service";
import { UserAccountsInstanceCountService, TUserAccountsInstanceCountService } from "./services/instance-count/service";
import { InviteeAccountService, TInviteeAccountService } from "./services/invitee-accounts/service";
import { MfaFactorService, TMfaFactorConfig, TMfaFactorService } from "./services/mfa-factors/service";
import { MfaLockoutService, TMfaLockoutService } from "./services/mfa-lockout/service";
import { MfaSessionService, TMfaSessionService } from "./services/mfa-session/service";
import { OneTimeTokenService, TOneTimeTokenConfig, TOneTimeTokenService } from "./services/one-time-tokens/service";
import { OrgSelectionService, TOrgSelectionService } from "./services/org-selection/service";
import { PasskeyService, TPasskeyConfig, TPasskeyService } from "./services/passkeys/service";
import {
  PasswordSignInService,
  TPasswordSignInConfig,
  TPasswordSignInService
} from "./services/password-sign-in/service";
import {
  SecretsActivationService,
  TSecretsActivationConfig,
  TSecretsActivationService
} from "./services/secrets-activation/service";
import { ServerAdminService, TServerAdminService } from "./services/server-admins/service";
import {
  SessionIssuanceService,
  TSessionIssuanceConfig,
  TSessionIssuanceService
} from "./services/session-issuance/service";
import { SessionService, TSessionConfig, TSessionService } from "./services/sessions/service";
import { SignInMfaService, TSignInMfaConfig, TSignInMfaService } from "./services/sign-in-mfa/service";
import { SignInNoticeService, TSignInNoticeConfig, TSignInNoticeService } from "./services/sign-in-notices/service";
import { SignupService, TSignupConfig, TSignupService } from "./services/signup/service";
import { TUserActionService, UserActionService } from "./services/user-actions/service";
import { TUserEngagementService, UserEngagementService } from "./services/user-engagement/service";
import { TUserService, UserService } from "./services/users/service";

export * from "./models/mfa-policy";
export * from "./models/provider-auth";
export type * from "./services/helpers/token-payloads";
export type { TIdpMfaSignal } from "./services/dependencies";
export { UserAliasType } from "./models/user-alias";
export * from "./models/mfa-session";
export * from "./models/email-dispatch";
export * from "./models/one-time-token";
export * from "./models/secrets-activation";
export * from "./models/session";
export * from "./models/user";
export { EmailAddress } from "./models/email-address";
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
export { registerSignupRouter } from "./router/signup-router";
export { recordSignInAudits } from "./router/helpers/sign-in-audits";
export type { TSignInAuditDeps } from "./router/helpers/sign-in-audits";
export { registerSignInMfaRouter } from "./router/sign-in-mfa-router";
export { registerSignInRouter } from "./router/sign-in-router";
export type { TGithubOrgSyncHook } from "./router/sign-in-router";
export { registerMfaSessionRouter, registerUserMfaRouter, registerUserMfaV2Router } from "./router/mfa-router";
export type { TEmailDomainOwnership, TSessionDevice, TUserNameMatch } from "./services/dependencies";
export type { TMfaFactorService } from "./services/mfa-factors/service";
export type { TMfaLockoutService } from "./services/mfa-lockout/service";
export type { TMfaSessionService } from "./services/mfa-session/service";
export type {
  TExternalAccount,
  TExternalAccountResolution,
  TFederatedAccountService,
  TResolveExternalAccountInput
} from "./services/federated-accounts/service";
export { ExternalIdentity } from "./models/external-identity";
export { signInAuditsOf, withSignInAudits } from "./services/helpers/sign-in-audit";
export type { TCaptchaService } from "./services/captcha/service";
export type { TCredentialService } from "./services/credentials/service";
export type { TEmailChangeService } from "./services/email-change/service";
export type { TEmailDispatchService } from "./services/email-dispatch/service";
export type { TInviteeAccountService } from "./services/invitee-accounts/service";
export type { TOneTimeTokenService } from "./services/one-time-tokens/service";
export type { TPasskeyService } from "./services/passkeys/service";
export type { TSecretsActivationService } from "./services/secrets-activation/service";
export type { TServerAdminService } from "./services/server-admins/service";
export type { TSignupService } from "./services/signup/service";
export type { TSessionService, TVerifiedRefreshToken } from "./services/sessions/service";
export type { TSignInAudit } from "./services/helpers/sign-in-audit";
export type { TProviderSession, TSessionIssuanceService } from "./services/session-issuance/service";
export type { TPasswordSignInService } from "./services/password-sign-in/service";
export type { TOrgSelectionService } from "./services/org-selection/service";
export type { TSignInMfaService } from "./services/sign-in-mfa/service";
export type { TSignInNoticeService } from "./services/sign-in-notices/service";
export type { TUserEngagementService } from "./services/user-engagement/service";
export type { TOrgUserMemberSearch, TUserService } from "./services/users/service";
export type { TUserActionService } from "./services/user-actions/service";
export type { TAccountDeletionService } from "./services/account-deletion/service";
export { AccountDeletion } from "./models/account-deletion";
export { UserDeletedEventV1 } from "./services/helpers/user-events";

export type TSignInConfig = TSessionIssuanceConfig & TPasswordSignInConfig & TSignInMfaConfig & TSignInNoticeConfig;

export type { TUserAccountsInstanceCounts, TUserAccountsInstanceCountService } from "./services/instance-count/service";

export type TUserAccountsDeps = {
  db: TDbClient;
  keyStore: TDomainKeyStore;
  actorContextService: TActorContextService<TActorContextBase>;
  membershipService: TMembershipService;
  groupService: TGroupService;
  orgPermissionService: TOrgPermissionService;
  organizationsService: TOrganizationsService;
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
  signup: TSignupConfig;
  // PYLON_API_KEY: wishes are refused without it.
  pylonApiKey?: string;
};

export class UserAccountsModule {
  readonly userService: TUserService;

  readonly userActionService: TUserActionService;

  readonly accountDeletionService: TAccountDeletionService;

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

  readonly sessionIssuanceService: TSessionIssuanceService;

  readonly passwordSignInService: TPasswordSignInService;

  readonly signInMfaService: TSignInMfaService;

  readonly signInNoticeService: TSignInNoticeService;

  readonly orgSelectionService: TOrgSelectionService;

  readonly federatedAccountService: TFederatedAccountService;

  readonly inviteeAccountService: TInviteeAccountService;

  readonly signupService: TSignupService;

  readonly serverAdminService: TServerAdminService;

  private dependents: TUserAccountsDependents | null = null;
  readonly userAccountsInstanceCountService: TUserAccountsInstanceCountService;

  constructor({
    db,
    keyStore,
    actorContextService,
    membershipService,
    groupService,
    orgPermissionService,
    organizationsService,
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
    signup,
    pylonApiKey
  }: TUserAccountsDeps) {
    const connection = poolStoreConnection(db);
    this.userAccountsInstanceCountService = new UserAccountsInstanceCountService(
      new UserAccountsInstanceCountStore(connection)
    );
    const userStore = new UserStore(connection);
    this.userService = new UserService(
      userStore,
      membershipService,
      groupService,
      orgPermissionService,
      organizationsService
    );
    this.userActionService = new UserActionService(
      new UserActionStore(connection),
      new TransactionRunner<TUserActionStores>(db, (trx, locks) => ({
        userActionStore: new UserActionStore(singleStoreConnection(trx)),
        locks
      }))
    );
    this.accountDeletionService = new AccountDeletionService(
      userStore,
      new TransactionRunner<TUserStores>(db, (trx, locks) => ({
        userStore: new UserStore(singleStoreConnection(trx)),
        locks
      })),
      membershipService,
      organizationsService,
      actorContextService,
      orgPermissionService,
      ssoSessionService,
      eventEmitterService
    );
    this.secretsActivationService = new SecretsActivationService(
      new TransactionRunner<TSecretsActivationStores>(db, (trx, locks) => ({
        secretsActivationStore: new SecretsActivationStore(singleStoreConnection(trx)),
        locks
      })),
      orgPermissionService,
      organizationsService,
      membershipService,
      userStore,
      secretsActivation
    );
    this.userEngagementService = new UserEngagementService(
      userStore,
      organizationsService,
      new PylonClient(pylonApiKey)
    );
    this.sessionService = new SessionService(
      new SessionStore(connection),
      new TransactionRunner<TSessionStores>(db, (trx, locks) => ({
        sessionStore: new SessionStore(singleStoreConnection(trx)),
        locks
      })),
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
    const mfaChallengeCache = new MfaChallengeCache(keyStore);
    this.mfaFactorService = new MfaFactorService(
      userStore,
      totpFactorStore,
      webAuthnCredentialStore,
      recoveryCodeStore,
      mfaRunner,
      mfaChallengeCache,
      kmsRootKeyService,
      organizationsService,
      mfa
    );
    this.passkeyService = new PasskeyService(
      userStore,
      webAuthnCredentialStore,
      mfaChallengeCache,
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
      mfaChallengeCache,
      this.oneTimeTokenService,
      this.sessionService,
      mailer,
      this.mfaFactorService,
      this.mfaLockoutService,
      organizationsService
    );
    const emailDispatchMetrics = new OtelEmailDispatchMetrics();
    this.captchaService = new CaptchaService(new CaptchaClient(captcha.secret), captcha);
    this.emailDispatchService = new EmailDispatchService(
      new EmailDispatchCache(keyStore),
      this.captchaService,
      emailDispatchMetrics,
      emailDispatch
    );
    this.credentialService = new CredentialService(
      userStore,
      this.oneTimeTokenService,
      this.sessionService,
      membershipService,
      this.emailDispatchService,
      new AccountRecoveryTokenCache(keyStore),
      new BreachedPasswordClient(),
      emailDispatchMetrics,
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
    this.sessionIssuanceService = new SessionIssuanceService(
      this.sessionService,
      this.mfaLockoutService,
      membershipService,
      signIn
    );
    this.passwordSignInService = new PasswordSignInService(
      userStore,
      this.captchaService,
      this.sessionIssuanceService,
      organizationsService,
      instanceConfigService,
      signIn
    );
    this.signInMfaService = new SignInMfaService(
      userStore,
      this.oneTimeTokenService,
      this.mfaFactorService,
      this.mfaLockoutService,
      this.sessionIssuanceService,
      organizationsService,
      mailer,
      signIn
    );
    this.signInNoticeService = new SignInNoticeService(
      userStore,
      membershipService,
      inAppNotificationService,
      mailer,
      signIn
    );
    this.orgSelectionService = new OrgSelectionService(
      userStore,
      membershipService,
      actorContextService,
      ssoSessionService,
      orgPermissionService,
      this.signInMfaService,
      this.sessionIssuanceService,
      this.signInNoticeService,
      () => this.registered().googleSsoLogins
    );
    this.federatedAccountService = new FederatedAccountService(
      userStore,
      new UserAliasStore(connection),
      new TransactionRunner<TFederatedAccountStores>(db, (trx, locks) => ({
        userStore: new UserStore(singleStoreConnection(trx)),
        userAliasStore: new UserAliasStore(singleStoreConnection(trx)),
        locks
      })),
      membershipService,
      organizationsService,
      emailDomainOwnership,
      this.oneTimeTokenService,
      this.sessionIssuanceService,
      mailer,
      { isCloud: signIn.isCloud }
    );
    this.inviteeAccountService = new InviteeAccountService(
      new TransactionRunner<TUserStores>(db, (trx, locks) => ({
        userStore: new UserStore(singleStoreConnection(trx)),
        locks
      }))
    );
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
      emailDispatchMetrics,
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
  }
}
