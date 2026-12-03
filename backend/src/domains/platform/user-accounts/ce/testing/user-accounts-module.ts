import { TDbClient } from "@app/db";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";

import { UserAccountsModule } from "../module";
import { FakeManagedEmailPolicy } from "./fake-managed-email-policy";

export const TEST_AUTH_SECRET = "user-accounts-integration-secret";

// For integration tests: Postgres, Access Control and Organizations on the same DB, an in-memory key store.
export const buildUserAccountsModule = (
  db: TDbClient,
  keyStore = new InMemoryKeyStore(),
  {
    mailer = new FakeMailer(),
    managedEmailPolicy = new FakeManagedEmailPolicy(),
    kmsCore = new FakeKmsCore()
  }: { mailer?: FakeMailer; managedEmailPolicy?: FakeManagedEmailPolicy; kmsCore?: FakeKmsCore } = {}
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
    mailer,
    managedEmailPolicy,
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
    captcha: {}
  });
};
