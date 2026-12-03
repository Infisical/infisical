import { TActorContextBase } from "@app/domains/lib/actor-context";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { TGroupService, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  TActorContextService,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";

import { EmailSignupOtpCache } from "../data-access/email-signup-otp-cache";
import { RefreshGraceCache } from "../data-access/refresh-grace-cache";
import {
  TOneTimeTokenStores,
  TSecretsActivationStores,
  TSessionStores,
  TUserActionStores
} from "../services/dependencies";
import { OneTimeTokenService } from "../services/one-time-tokens/service";
import { SecretsActivationService, TSecretsActivationConfig } from "../services/secrets-activation/service";
import { SessionService } from "../services/sessions/service";
import { UserEngagementService } from "../services/user-engagement/service";
import { UserService } from "../services/users/service";
import { FakeUserEngagementClient } from "./fake-user-engagement-client";
import { InMemoryOneTimeTokenStore } from "./in-memory-one-time-token-store";
import { InMemorySecretsActivationStore } from "./in-memory-secrets-activation-store";
import { InMemorySessionStore } from "./in-memory-session-store";
import { InMemoryUserActionStore } from "./in-memory-user-action-store";
import { InMemoryUserStore } from "./in-memory-user-store";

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
  keyStore = new InMemoryKeyStore()
}: {
  membershipService: TMembershipService;
  groupService: TGroupService;
  orgPermissionService: TOrgPermissionService;
  actorContextService?: TActorContextService<TActorContextBase>;
  organizationsService?: TOrganizationsService;
  secretsActivation?: TSecretsActivationConfig;
  keyStore?: InMemoryKeyStore;
}) => {
  const userStore = new InMemoryUserStore();
  const userActionStore = new InMemoryUserActionStore();
  const secretsActivationStore = new InMemorySecretsActivationStore();
  const engagementClient = new FakeUserEngagementClient();
  const sessionStore = new InMemorySessionStore();
  const oneTimeTokenStore = new InMemoryOneTimeTokenStore();
  return {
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
    sessionService: new SessionService(
      sessionStore,
      new InMemoryTransactionRunner<TSessionStores>(sessionStore, (locks) => ({ sessionStore, locks })),
      userStore,
      new RefreshGraceCache(keyStore),
      membershipService,
      actorContextService,
      organizationsService,
      { authSecret: TEST_AUTH_SECRET, accessTokenLifetime: "1d", refreshTokenLifetime: "90d" }
    ),
    oneTimeTokenService: new OneTimeTokenService(
      oneTimeTokenStore,
      new InMemoryTransactionRunner<TOneTimeTokenStores>(oneTimeTokenStore, (locks) => ({ oneTimeTokenStore, locks })),
      new EmailSignupOtpCache(keyStore),
      { authSecret: TEST_AUTH_SECRET, saltRounds: 4, emailSignupOtpTtlInSeconds: 300 }
    )
  };
};
