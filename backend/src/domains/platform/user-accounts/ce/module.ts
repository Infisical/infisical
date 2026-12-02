import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TGroupService, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TOrganizationsService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";

import { PylonClient } from "./clients/pylon/client";
import { SecretsActivationStore } from "./data-access/secrets-activation-store";
import { UserActionStore } from "./data-access/user-action-store";
import { UserStore } from "./data-access/user-store";
import { TSecretsActivationStores, TUserActionStores } from "./services/dependencies";
import {
  SecretsActivationService,
  TSecretsActivationConfig,
  TSecretsActivationService
} from "./services/secrets-activation/service";
import { TUserEngagementService, UserEngagementService } from "./services/user-engagement/service";
import { TUserService, UserService } from "./services/users/service";

export * from "./models/secrets-activation";
export * from "./models/user";
export {
  registerUserActionRouter,
  registerUserActivationRouter,
  registerUserEngagementRouter,
  registerUserRouter,
  registerUserV2Router
} from "./router/user-router";
export type { TUserAccountsRouterDeps } from "./router/user-router";
export type { TUserAccount, TUserProfile } from "./services/dependencies";
export type { TSecretsActivationService, TSecretsActivationStatus } from "./services/secrets-activation/service";
export type { TUserEngagementService } from "./services/user-engagement/service";
export type { TUserService } from "./services/users/service";

export type TUserAccountsDeps = {
  db: TDbClient;
  membershipService: TMembershipService;
  groupService: TGroupService;
  orgPermissionService: TOrgPermissionService;
  organizationsService: TOrganizationsService;
  secretsActivation: TSecretsActivationConfig;
  // PYLON_API_KEY: wishes are refused without it.
  pylonApiKey?: string;
};

export class UserAccountsModule {
  readonly userService: TUserService;

  readonly secretsActivationService: TSecretsActivationService;

  readonly userEngagementService: TUserEngagementService;

  constructor({
    db,
    membershipService,
    groupService,
    orgPermissionService,
    organizationsService,
    secretsActivation,
    pylonApiKey
  }: TUserAccountsDeps) {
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
      orgPermissionService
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
  }
}
