import { TDbClient } from "@app/db";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { FakeInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/testing/fake-in-app-notification-service";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";

import { UserAccountsModule } from "../module";
import { FakeEmailDomainOwnership } from "./fake-email-domain-ownership";
import { FakeManagedEmailPolicy } from "./fake-managed-email-policy";

export const TEST_AUTH_SECRET = "user-accounts-integration-secret";

// For integration tests: Postgres, Access Control and Organizations on the same DB, an in-memory key store.
export const buildUserAccountsModule = (
  db: TDbClient,
  keyStore = new InMemoryKeyStore(),
  {
    mailer = new FakeMailer(),
    managedEmailPolicy = new FakeManagedEmailPolicy(),
    kmsCore = new FakeKmsCore(),
    emailDomainOwnership = new FakeEmailDomainOwnership()
  }: {
    mailer?: FakeMailer;
    managedEmailPolicy?: FakeManagedEmailPolicy;
    kmsCore?: FakeKmsCore;
    emailDomainOwnership?: FakeEmailDomainOwnership;
  } = {}
) => {
  const { membershipService, groupService } = accessControlServices(db);
  const organizations = buildOrganizationsModule(db);
  return new UserAccountsModule({
    db,
    keyStore,
    actorContextService: organizations.actorContextService,
    membershipService,
    groupService,
    orgPermissionService: organizations.orgPermissionService,
    organizationsService: organizations.organizationsService,
    orgMembershipService: organizations.orgMembershipService,
    ssoSessionService: organizations.ssoSessionService,
    instanceConfigService: new FakeInstanceConfigService(),
    inAppNotificationService: new FakeInAppNotificationService(),
    mailer,
    managedEmailPolicy,
    emailDomainOwnership,
    secretsActivation: { orgMaxAgeMonths: 3, orgMaxMembers: 5 },
    sessions: { authSecret: TEST_AUTH_SECRET, accessTokenLifetime: "1d", refreshTokenLifetime: "90d" },
    oneTimeTokens: { authSecret: TEST_AUTH_SECRET, saltRounds: 4, emailSignupOtpTtlInSeconds: 300 },
    kmsRootKeyService: kmsCore.kmsRootKeyService,
    mfa: { isSmtpConfigured: true, siteUrl: "http://localhost:8080", isFipsEnabled: () => false },
    credentials: {
      authSecret: TEST_AUTH_SECRET,
      saltRounds: 4,
      recoveryTokenLifetime: "15m",
      siteUrl: "https://app.infisical.test",
      isCloud: false
    },
    emailDispatch: { authSecret: TEST_AUTH_SECRET },
    captcha: {},
    signIn: {
      authSecret: TEST_AUTH_SECRET,
      accessTokenLifetime: "1d",
      refreshTokenLifetime: "90d",
      mfaTokenLifetime: "5m",
      signupTokenLifetime: "15m",
      siteUrl: "https://app.infisical.test",
      isCloud: false,
      isTelemetryEnabled: false
    }
  });
};
