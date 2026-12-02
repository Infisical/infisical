import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { TGroupService, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TOrganizationsService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";

import { TSecretsActivationStores, TUserActionStores } from "../services/dependencies";
import { SecretsActivationService, TSecretsActivationConfig } from "../services/secrets-activation/service";
import { UserEngagementService } from "../services/user-engagement/service";
import { UserService } from "../services/users/service";
import { FakeUserEngagementClient } from "./fake-user-engagement-client";
import { InMemorySecretsActivationStore } from "./in-memory-secrets-activation-store";
import { InMemoryUserActionStore } from "./in-memory-user-action-store";
import { InMemoryUserStore } from "./in-memory-user-store";

// Real services over in-memory stores and the given Access Control and Organizations (usually buildAccessControl()
// and buildOrganizations()). Add users with `userStore.add`.
export const buildUserAccounts = ({
  membershipService,
  groupService,
  orgPermissionService,
  organizationsService = new FakeOrganizationsService(),
  secretsActivation = { orgMaxAgeMonths: 3, orgMaxMembers: 5 }
}: {
  membershipService: TMembershipService;
  groupService: TGroupService;
  orgPermissionService: TOrgPermissionService;
  organizationsService?: TOrganizationsService;
  secretsActivation?: TSecretsActivationConfig;
}) => {
  const userStore = new InMemoryUserStore();
  const userActionStore = new InMemoryUserActionStore();
  const secretsActivationStore = new InMemorySecretsActivationStore();
  const engagementClient = new FakeUserEngagementClient();
  return {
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
    userEngagementService: new UserEngagementService(userStore, organizationsService, engagementClient)
  };
};
