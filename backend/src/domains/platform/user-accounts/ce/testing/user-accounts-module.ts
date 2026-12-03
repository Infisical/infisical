import { TDbClient } from "@app/db";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";

import { UserAccountsModule } from "../module";

export const TEST_AUTH_SECRET = "user-accounts-integration-secret";

// For integration tests: Postgres, Access Control and Organizations on the same DB, an in-memory key store.
export const buildUserAccountsModule = (db: TDbClient, keyStore = new InMemoryKeyStore()) => {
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
    secretsActivation: { orgMaxAgeMonths: 3, orgMaxMembers: 5 },
    sessions: { authSecret: TEST_AUTH_SECRET, accessTokenLifetime: "1d", refreshTokenLifetime: "90d" },
    oneTimeTokens: { authSecret: TEST_AUTH_SECRET, saltRounds: 4, emailSignupOtpTtlInSeconds: 300 }
  });
};
