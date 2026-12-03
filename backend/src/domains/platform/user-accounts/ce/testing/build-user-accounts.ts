import { TActorContextBase } from "@app/domains/lib/actor-context";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { TGroupService, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import {
  TActorContextService,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";

import { EmailSignupOtpCache } from "../data-access/email-signup-otp-cache";
import { MfaChallengeCache } from "../data-access/mfa-challenge-cache";
import { MfaLockoutCache } from "../data-access/mfa-lockout-cache";
import { MfaSessionCache } from "../data-access/mfa-session-cache";
import { RefreshGraceCache } from "../data-access/refresh-grace-cache";
import {
  TMfaLockoutStores,
  TMfaStores,
  TOneTimeTokenStores,
  TSecretsActivationStores,
  TSessionStores,
  TUserActionStores
} from "../services/dependencies";
import { MfaFactorService } from "../services/mfa-factors/service";
import { MfaLockoutService } from "../services/mfa-lockout/service";
import { MfaSessionService } from "../services/mfa-session/service";
import { OneTimeTokenService } from "../services/one-time-tokens/service";
import { PasskeyService } from "../services/passkeys/service";
import { SecretsActivationService, TSecretsActivationConfig } from "../services/secrets-activation/service";
import { SessionService } from "../services/sessions/service";
import { UserEngagementService } from "../services/user-engagement/service";
import { UserService } from "../services/users/service";
import { FakeUserEngagementClient } from "./fake-user-engagement-client";
import { InMemoryOneTimeTokenStore } from "./in-memory-one-time-token-store";
import { InMemoryRecoveryCodeStore } from "./in-memory-recovery-code-store";
import { InMemorySecretsActivationStore } from "./in-memory-secrets-activation-store";
import { InMemorySessionStore } from "./in-memory-session-store";
import { InMemoryTotpFactorStore } from "./in-memory-totp-factor-store";
import { InMemoryUserActionStore } from "./in-memory-user-action-store";
import { InMemoryUserStore } from "./in-memory-user-store";
import { InMemoryWebAuthnCredentialStore } from "./in-memory-webauthn-credential-store";

export const TEST_AUTH_SECRET = "user-accounts-test-secret";

const actorContextNotGiven = new Proxy({} as TActorContextService<TActorContextBase>, {
  get: () => {
    throw new Error("buildUserAccounts: pass actorContextService to use sessions");
  }
});

// Real services over in-memory stores and the given Access Control and Organizations (usually buildAccessControl()
// and buildOrganizations()). Add users with `userStore.add`. Sessions need actorContextService; keyStore is in memory
// with the given clock.
export const buildUserAccounts = ({
  membershipService,
  groupService,
  orgPermissionService,
  actorContextService = actorContextNotGiven,
  organizationsService = new FakeOrganizationsService(),
  secretsActivation = { orgMaxAgeMonths: 3, orgMaxMembers: 5 },
  keyStore = new InMemoryKeyStore(),
  mailer = new FakeMailer(),
  kmsCore = new FakeKmsCore(),
  mfa = {}
}: {
  membershipService: TMembershipService;
  groupService: TGroupService;
  orgPermissionService: TOrgPermissionService;
  actorContextService?: TActorContextService<TActorContextBase>;
  organizationsService?: TOrganizationsService;
  secretsActivation?: TSecretsActivationConfig;
  keyStore?: InMemoryKeyStore;
  mailer?: FakeMailer;
  kmsCore?: FakeKmsCore;
  mfa?: { isSmtpConfigured?: boolean; siteUrl?: string; isFipsEnabled?: () => boolean };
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
  const sessionStoreRunner = new InMemoryTransactionRunner<TSessionStores>(sessionStore, (locks) => ({
    sessionStore,
    locks
  }));
  const oneTimeTokenService = new OneTimeTokenService(
    oneTimeTokenStore,
    new InMemoryTransactionRunner<TOneTimeTokenStores>(oneTimeTokenStore, (locks) => ({ oneTimeTokenStore, locks })),
    new EmailSignupOtpCache(keyStore),
    { authSecret: TEST_AUTH_SECRET, saltRounds: 4, emailSignupOtpTtlInSeconds: 300 }
  );
  const sessionService = new SessionService(
    sessionStore,
    sessionStoreRunner,
    userStore,
    new RefreshGraceCache(keyStore),
    membershipService,
    actorContextService,
    organizationsService,
    { authSecret: TEST_AUTH_SECRET, accessTokenLifetime: "1d", refreshTokenLifetime: "90d" }
  );
  const challengeCache = new MfaChallengeCache(keyStore);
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
    challengeCache,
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
  return {
    mailer,
    kmsCore,
    totpFactorStore,
    webAuthnCredentialStore,
    recoveryCodeStore,
    mfaFactorService,
    mfaLockoutService,
    passkeyService: new PasskeyService(
      userStore,
      webAuthnCredentialStore,
      new InMemoryTransactionRunner<TMfaStores>(mfaState, (locks) => ({
        userStore,
        totpFactorStore,
        webAuthnCredentialStore,
        recoveryCodeStore,
        locks
      })),
      challengeCache,
      oneTimeTokenService,
      mfaFactorService,
      mfaConfig
    ),
    mfaSessionService: new MfaSessionService(
      userStore,
      new MfaSessionCache(keyStore),
      challengeCache,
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
    userService: new UserService(
      userStore,
      userActionStore,
      new InMemoryTransactionRunner<TUserActionStores>(userActionStore, (locks) => ({ userActionStore, locks })),
      membershipService,
      groupService,
      orgPermissionService
    ),
    secretsActivationService: new SecretsActivationService(
      new InMemoryTransactionRunner<TSecretsActivationStores>(secretsActivationStore, (locks) => ({
        secretsActivationStore,
        locks
      })),
      orgPermissionService,
      organizationsService,
      secretsActivation
    ),
    userEngagementService: new UserEngagementService(userStore, organizationsService, engagementClient),
    sessionService,
    oneTimeTokenService
  };
};
