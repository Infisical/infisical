import { TDbClient } from "@app/db";
import { TActorContextBase } from "@app/domains/lib/actor-context";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TGroupService, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  TActorContextService,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { PylonClient } from "./clients/pylon/client";
import { EmailSignupOtpCache } from "./data-access/email-signup-otp-cache";
import { OneTimeTokenStore } from "./data-access/one-time-token-store";
import { RefreshGraceCache } from "./data-access/refresh-grace-cache";
import { SecretsActivationStore } from "./data-access/secrets-activation-store";
import { SessionStore } from "./data-access/session-store";
import { UserActionStore } from "./data-access/user-action-store";
import { UserStore } from "./data-access/user-store";
import {
  TOneTimeTokenStores,
  TSecretsActivationStores,
  TSessionStores,
  TUserActionStores
} from "./services/dependencies";
import { OneTimeTokenService, TOneTimeTokenConfig, TOneTimeTokenService } from "./services/one-time-tokens/service";
import {
  SecretsActivationService,
  TSecretsActivationConfig,
  TSecretsActivationService
} from "./services/secrets-activation/service";
import { SessionService, TSessionConfig, TSessionService } from "./services/sessions/service";
import { TUserEngagementService, UserEngagementService } from "./services/user-engagement/service";
import { TUserService, UserService } from "./services/users/service";

export * from "./models/one-time-token";
export * from "./models/secrets-activation";
export * from "./models/session";
export * from "./models/user";
export {
  registerUserActionRouter,
  registerUserActivationRouter,
  registerUserEngagementRouter,
  registerUserRouter,
  registerUserV2Router
} from "./router/user-router";
export { registerAuthRouter, registerSessionV2Router } from "./router/session-router";
export type { TSessionRouterDeps } from "./router/session-router";
export type { TUserAccountsRouterDeps } from "./router/user-router";
export type { TUserAccount, TUserProfile } from "./services/dependencies";
export type { TOneTimeTokenService } from "./services/one-time-tokens/service";
export type { TSecretsActivationService, TSecretsActivationStatus } from "./services/secrets-activation/service";
export type {
  TAuthenticatedSession,
  TRefreshRotation,
  TSessionService,
  TVerifiedRefreshToken
} from "./services/sessions/service";
export type { TSessionTransaction } from "./services/sessions/session-transaction";
export type { TUserEngagementService } from "./services/user-engagement/service";
export type { TUserService } from "./services/users/service";

export type TUserAccountsDeps = {
  db: TDbClient;
  keyStore: TDomainKeyStore;
  actorContextService: TActorContextService<TActorContextBase>;
  membershipService: TMembershipService;
  groupService: TGroupService;
  orgPermissionService: TOrgPermissionService;
  organizationsService: TOrganizationsService;
  secretsActivation: TSecretsActivationConfig;
  sessions: TSessionConfig;
  oneTimeTokens: TOneTimeTokenConfig;
  // PYLON_API_KEY: wishes are refused without it.
  pylonApiKey?: string;
};

export class UserAccountsModule {
  readonly userService: TUserService;

  readonly secretsActivationService: TSecretsActivationService;

  readonly userEngagementService: TUserEngagementService;

  readonly sessionService: TSessionService;

  readonly oneTimeTokenService: TOneTimeTokenService;

  constructor({
    db,
    keyStore,
    actorContextService,
    membershipService,
    groupService,
    orgPermissionService,
    organizationsService,
    secretsActivation,
    sessions,
    oneTimeTokens,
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
  }
}
