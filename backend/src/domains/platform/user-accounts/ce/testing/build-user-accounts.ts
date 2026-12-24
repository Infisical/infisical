import { TActorContextBase } from "@app/domains/lib/actor-context";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { TGroupService, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import { FakeInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/testing/fake-in-app-notification-service";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  TActorContextService,
  TOrganizationsService,
  TOrgPermissionService,
  TSsoSessionService
} from "@app/domains/platform/organizations/ce/module";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";

import { AccountRecoveryTokenCache } from "../data-access/account-recovery-token-cache";
import { EmailDispatchCache } from "../data-access/email-dispatch-cache";
import { EmailSignupOtpCache } from "../data-access/email-signup-otp-cache";
import { MfaChallengeCache } from "../data-access/mfa-challenge-cache";
import { MfaLockoutCache } from "../data-access/mfa-lockout-cache";
import { MfaSessionCache } from "../data-access/mfa-session-cache";
import { RefreshGraceCache } from "../data-access/refresh-grace-cache";
import { AccountDeletionService } from "../services/account-deletion/service";
import { CaptchaService, TCaptchaConfig } from "../services/captcha/service";
import { CredentialService } from "../services/credentials/service";
import {
  TEmailChangeStores,
  TFederatedAccountStores,
  TMfaLockoutStores,
  TMfaStores,
  TOneTimeTokenStores,
  TSecretsActivationStores,
  TSessionStores,
  TSignupStores,
  TUserActionStores,
  TUserStores
} from "../services/dependencies";
import { EmailChangeService } from "../services/email-change/service";
import { EmailDispatchService } from "../services/email-dispatch/service";
import { FederatedAccountService } from "../services/federated-accounts/service";
import { InviteeAccountService } from "../services/invitee-accounts/service";
import { MfaFactorService } from "../services/mfa-factors/service";
import { MfaLockoutService } from "../services/mfa-lockout/service";
import { MfaSessionService } from "../services/mfa-session/service";
import { OneTimeTokenService } from "../services/one-time-tokens/service";
import { OrgSelectionService } from "../services/org-selection/service";
import { PasskeyService } from "../services/passkeys/service";
import { PasswordSignInService } from "../services/password-sign-in/service";
import { SecretsActivationService, TSecretsActivationConfig } from "../services/secrets-activation/service";
import { ServerAdminService } from "../services/server-admins/service";
import { SessionIssuanceService } from "../services/session-issuance/service";
import { SessionService } from "../services/sessions/service";
import { SignInMfaService } from "../services/sign-in-mfa/service";
import { SignInNoticeService } from "../services/sign-in-notices/service";
import { SignupService, TSignupConfig } from "../services/signup/service";
import { UserActionService } from "../services/user-actions/service";
import { UserEngagementService } from "../services/user-engagement/service";
import { UserService } from "../services/users/service";
import { FakeBreachedPasswordClient } from "./fake-breached-password-client";
import { FakeCaptchaClient } from "./fake-captcha-client";
import { FakeEmailDispatchMetrics } from "./fake-email-dispatch-metrics";
import { FakeEmailDomainOwnership } from "./fake-email-domain-ownership";
import { FakeGoogleSsoLogins } from "./fake-google-sso-logins";
import { FakeManagedEmailPolicy } from "./fake-managed-email-policy";
import { FakeSsoEnforcedDomains } from "./fake-sso-enforced-domains";
import { FakeUserEngagementClient } from "./fake-user-engagement-client";
import { InMemoryOnboardingResponseStore } from "./in-memory-onboarding-response-store";
import { InMemoryOneTimeTokenStore } from "./in-memory-one-time-token-store";
import { InMemoryRecoveryCodeStore } from "./in-memory-recovery-code-store";
import { InMemorySecretsActivationStore } from "./in-memory-secrets-activation-store";
import { InMemorySessionStore } from "./in-memory-session-store";
import { InMemoryTotpFactorStore } from "./in-memory-totp-factor-store";
import { InMemoryUserActionStore } from "./in-memory-user-action-store";
import { InMemoryUserAliasStore } from "./in-memory-user-alias-store";
import { InMemoryUserStore } from "./in-memory-user-store";
import { InMemoryWebAuthnCredentialStore } from "./in-memory-webauthn-credential-store";

export const TEST_AUTH_SECRET = "user-accounts-test-secret";

const actorContextNotGiven = new Proxy({} as TActorContextService<TActorContextBase>, {
  get: () => {
    throw new Error("buildUserAccounts: pass actorContextService to use sessions");
  }
});

const ssoSessionNotGiven = new Proxy({} as TSsoSessionService, {
  get: () => {
    throw new Error("buildUserAccounts: pass ssoSessionService to select an organization");
  }
});

const TEST_SIGNUP_CONFIG: TSignupConfig = {
  siteUrl: "https://app.infisical.test",
  isCloud: false,
  authSecret: TEST_AUTH_SECRET,
  signupTokenLifetime: "15m"
};

// Real services over in-memory stores and the given Access Control and Organizations (usually buildAccessControl()
// and buildOrganizations()). Add users with `userStore.add`. Sessions need actorContextService; keyStore is in memory
// with the given clock.
export const buildUserAccounts = ({
  membershipService,
  groupService,
  orgPermissionService,
  actorContextService = actorContextNotGiven,
  ssoSessionService = ssoSessionNotGiven,
  organizationsService = new FakeOrganizationsService(),
  instanceConfigService = new FakeInstanceConfigService(),
  inAppNotificationService = new FakeInAppNotificationService(),
  emailDomainOwnership = new FakeEmailDomainOwnership(),
  secretsActivation = { orgMaxAgeMonths: 3, orgMaxMembers: 5 },
  keyStore = new InMemoryKeyStore(),
  mailer = new FakeMailer(),
  kmsCore = new FakeKmsCore(),
  licenseService = new FakeLicenseService(),
  googleSsoLogins = new FakeGoogleSsoLogins(),
  mfa = {},
  captcha = {},
  eventEmitterService = new FakeEventEmitterService()
}: {
  membershipService: TMembershipService;
  groupService: TGroupService;
  orgPermissionService: TOrgPermissionService;
  actorContextService?: TActorContextService<TActorContextBase>;
  ssoSessionService?: TSsoSessionService;
  organizationsService?: TOrganizationsService;
  instanceConfigService?: TInstanceConfigService;
  inAppNotificationService?: TInAppNotificationService;
  emailDomainOwnership?: FakeEmailDomainOwnership;
  secretsActivation?: TSecretsActivationConfig;
  keyStore?: InMemoryKeyStore;
  mailer?: FakeMailer;
  kmsCore?: FakeKmsCore;
  licenseService?: TLicenseService;
  googleSsoLogins?: FakeGoogleSsoLogins;
  mfa?: { isSmtpConfigured?: boolean; siteUrl?: string; isFipsEnabled?: () => boolean };
  captcha?: TCaptchaConfig;
  eventEmitterService?: FakeEventEmitterService;
}) => {
  const userStore = new InMemoryUserStore();
  const userActionStore = new InMemoryUserActionStore();
  const secretsActivationStore = new InMemorySecretsActivationStore();
  const engagementClient = new FakeUserEngagementClient();
  const sessionStore = new InMemorySessionStore();
  const oneTimeTokenStore = new InMemoryOneTimeTokenStore();
  const totpFactorStore = new InMemoryTotpFactorStore();
  const webAuthnCredentialStore = new InMemoryWebAuthnCredentialStore();
  const recoveryCodeStore = new InMemoryRecoveryCodeStore();
  const userAliasStore = new InMemoryUserAliasStore();
  const captchaClient = new FakeCaptchaClient();
  const breachedPasswordClient = new FakeBreachedPasswordClient();
  const emailDispatchMetrics = new FakeEmailDispatchMetrics();
  const managedEmailPolicy = new FakeManagedEmailPolicy();
  const ssoEnforcedDomains = new FakeSsoEnforcedDomains();
  const onboardingResponseStore = new InMemoryOnboardingResponseStore();
  const mfaState = {
    snapshot: () => [
      userStore.snapshot(),
      totpFactorStore.snapshot(),
      webAuthnCredentialStore.snapshot(),
      recoveryCodeStore.snapshot()
    ],
    restore: (snapshot: unknown) => {
      const [users, totp, passkeys, codes] = snapshot as unknown[];
      userStore.restore(users);
      totpFactorStore.restore(totp);
      webAuthnCredentialStore.restore(passkeys);
      recoveryCodeStore.restore(codes);
    }
  };
  const mfaConfig = {
    isSmtpConfigured: true,
    siteUrl: "http://localhost:8080",
    isFipsEnabled: () => false,
    ...mfa
  };
  const oneTimeTokenService = new OneTimeTokenService(
    oneTimeTokenStore,
    new InMemoryTransactionRunner<TOneTimeTokenStores>(oneTimeTokenStore, (locks) => ({ oneTimeTokenStore, locks })),
    new EmailSignupOtpCache(keyStore),
    { authSecret: TEST_AUTH_SECRET, saltRounds: 4, emailSignupOtpTtlInSeconds: 300 }
  );
  const sessionService = new SessionService(
    sessionStore,
    new InMemoryTransactionRunner<TSessionStores>(sessionStore, (locks) => ({ sessionStore, locks })),
    userStore,
    new RefreshGraceCache(keyStore),
    membershipService,
    actorContextService,
    organizationsService,
    { authSecret: TEST_AUTH_SECRET, accessTokenLifetime: "1d", refreshTokenLifetime: "90d" }
  );
  const mfaChallengeCache = new MfaChallengeCache(keyStore);
  const mfaFactorService = new MfaFactorService(
    userStore,
    totpFactorStore,
    webAuthnCredentialStore,
    recoveryCodeStore,
    new InMemoryTransactionRunner<TMfaStores>(mfaState, (locks) => ({
      userStore,
      totpFactorStore,
      webAuthnCredentialStore,
      recoveryCodeStore,
      locks
    })),
    mfaChallengeCache,
    kmsCore.kmsRootKeyService,
    organizationsService,
    mfaConfig
  );
  const mfaLockoutService = new MfaLockoutService(
    new InMemoryTransactionRunner<TMfaLockoutStores>(userStore, (locks) => ({ userStore, locks })),
    new MfaLockoutCache(keyStore),
    oneTimeTokenService,
    mailer,
    mfaConfig
  );
  const captchaService = new CaptchaService(captchaClient, captcha);
  const emailDispatchService = new EmailDispatchService(
    new EmailDispatchCache(keyStore),
    captchaService,
    emailDispatchMetrics,
    { authSecret: TEST_AUTH_SECRET }
  );
  const sessionIssuanceService = new SessionIssuanceService(sessionService, mfaLockoutService, membershipService, {
    authSecret: TEST_AUTH_SECRET,
    signupTokenLifetime: "15m"
  });
  const signInMfaService = new SignInMfaService(
    userStore,
    oneTimeTokenService,
    mfaFactorService,
    mfaLockoutService,
    sessionIssuanceService,
    organizationsService,
    mailer,
    { authSecret: TEST_AUTH_SECRET, mfaTokenLifetime: "5m", isCloud: false }
  );
  const signInNoticeService = new SignInNoticeService(userStore, membershipService, inAppNotificationService, mailer, {
    siteUrl: "https://app.infisical.test"
  });
  const federatedAccountService = new FederatedAccountService(
    userStore,
    userAliasStore,
    new InMemoryTransactionRunner<TFederatedAccountStores>(
      {
        snapshot: () => ({ users: userStore.snapshot(), aliases: userAliasStore.snapshot() }),
        restore: (snapshot) => {
          const state = snapshot as { users: unknown; aliases: unknown };
          userStore.restore(state.users);
          userAliasStore.restore(state.aliases);
        }
      },
      (locks) => ({ userStore, userAliasStore, locks })
    ),
    membershipService,
    organizationsService,
    emailDomainOwnership,
    oneTimeTokenService,
    sessionIssuanceService,
    mailer,
    { isCloud: false }
  );
  const inviteeAccountService = new InviteeAccountService(
    new InMemoryTransactionRunner<TUserStores>(userStore, (locks) => ({ userStore, locks }))
  );
  const signupService = new SignupService(
    userStore,
    userAliasStore,
    new InMemoryTransactionRunner<TSignupStores>(
      {
        snapshot: () => ({ users: userStore.snapshot(), aliases: userAliasStore.snapshot() }),
        restore: (snapshot) => {
          const state = snapshot as { users: unknown; aliases: unknown };
          userStore.restore(state.users);
          userAliasStore.restore(state.aliases);
        }
      },
      (locks) => ({ userStore, userAliasStore, locks })
    ),
    onboardingResponseStore,
    oneTimeTokenService,
    emailDispatchService,
    emailDispatchMetrics,
    instanceConfigService,
    ssoEnforcedDomains,
    mailer,
    TEST_SIGNUP_CONFIG
  );
  return {
    sessionIssuanceService,
    passwordSignInService: new PasswordSignInService(
      userStore,
      captchaService,
      sessionIssuanceService,
      organizationsService,
      instanceConfigService,
      { isTelemetryEnabled: false }
    ),
    signInMfaService,
    signInNoticeService,
    orgSelectionService: new OrgSelectionService(
      userStore,
      membershipService,
      actorContextService,
      ssoSessionService,
      orgPermissionService,
      signInMfaService,
      sessionIssuanceService,
      signInNoticeService,
      () => googleSsoLogins
    ),
    signupService,
    serverAdminService: new ServerAdminService(
      userStore,
      new InMemoryTransactionRunner<TUserStores>(userStore, (locks) => ({ userStore, locks })),
      licenseService
    ),
    ssoEnforcedDomains,
    onboardingResponseStore,
    federatedAccountService,
    inviteeAccountService,
    googleSsoLogins,
    emailDomainOwnership,
    instanceConfigService,
    inAppNotificationService,
    mailer,
    kmsCore,
    userAliasStore,
    captchaClient,
    breachedPasswordClient,
    emailDispatchMetrics,
    managedEmailPolicy,
    emailDispatchService,
    captchaService,
    credentialService: new CredentialService(
      userStore,
      oneTimeTokenService,
      sessionService,
      membershipService,
      emailDispatchService,
      new AccountRecoveryTokenCache(keyStore),
      breachedPasswordClient,
      emailDispatchMetrics,
      mailer,
      {
        authSecret: TEST_AUTH_SECRET,
        saltRounds: 4,
        recoveryTokenLifetime: "15m",
        siteUrl: "https://app.infisical.test",
        isCloud: false
      }
    ),
    emailChangeService: new EmailChangeService(
      userStore,
      new InMemoryTransactionRunner<TEmailChangeStores>(
        {
          snapshot: () => ({ users: userStore.snapshot(), aliases: userAliasStore.snapshot() }),
          restore: (snapshot) => {
            const state = snapshot as { users: unknown; aliases: unknown };
            userStore.restore(state.users);
            userAliasStore.restore(state.aliases);
          }
        },
        (locks) => ({ userStore, userAliasStore, locks })
      ),
      oneTimeTokenService,
      sessionService,
      managedEmailPolicy,
      mailer,
      { isCloud: false }
    ),
    totpFactorStore,
    webAuthnCredentialStore,
    recoveryCodeStore,
    mfaFactorService,
    mfaLockoutService,
    passkeyService: new PasskeyService(
      userStore,
      webAuthnCredentialStore,
      mfaChallengeCache,
      oneTimeTokenService,
      mfaFactorService,
      mfaConfig
    ),
    mfaSessionService: new MfaSessionService(
      userStore,
      new MfaSessionCache(keyStore),
      mfaChallengeCache,
      oneTimeTokenService,
      sessionService,
      mailer,
      mfaFactorService,
      mfaLockoutService,
      organizationsService
    ),
    sessionStore,
    oneTimeTokenStore,
    keyStore,
    userStore,
    userActionStore,
    secretsActivationStore,
    engagementClient,
    eventEmitterService,
    userService: new UserService(
      userStore,
      membershipService,
      groupService,
      orgPermissionService,
      organizationsService
    ),
    userActionService: new UserActionService(
      userActionStore,
      new InMemoryTransactionRunner<TUserActionStores>(userActionStore, (locks) => ({ userActionStore, locks }))
    ),
    accountDeletionService: new AccountDeletionService(
      userStore,
      new InMemoryTransactionRunner<TUserStores>(userStore, (locks) => ({ userStore, locks })),
      membershipService,
      organizationsService,
      actorContextService,
      orgPermissionService,
      ssoSessionService,
      eventEmitterService
    ),
    secretsActivationService: new SecretsActivationService(
      new InMemoryTransactionRunner<TSecretsActivationStores>(secretsActivationStore, (locks) => ({
        secretsActivationStore,
        locks
      })),
      orgPermissionService,
      organizationsService,
      membershipService,
      userStore,
      secretsActivation
    ),
    userEngagementService: new UserEngagementService(userStore, organizationsService, engagementClient),
    sessionService,
    oneTimeTokenService
  };
};
