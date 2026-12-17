import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TActorContextService } from "@app/domains/platform/organizations/ce/module";

import { AccessTokenSigner } from "../clients/access-token/signer";
import { RevocationCache } from "../data-access/revocation-cache";
import { TokenUsesCache } from "../data-access/token-uses-cache";
import { TrustedIpCache } from "../data-access/trusted-ip-cache";
import { AccessTokenService, TAccessTokenServiceConfig } from "../services/access-tokens/service";
import {
  TAccessTokenStore,
  TAuthMethodTrustedIps,
  TIdentityStore,
  TMachineIdentitiesStores,
  TRevocationStore
} from "../services/dependencies";
import { InMemoryAuthMethodTrustedIps } from "./in-memory-auth-method-trusted-ips";

// The real AccessTokenService over the given stores, with Redis in memory, for tests of code that revokes or issues.
export const buildAccessTokenService = ({
  accessTokenStore,
  revocationStore,
  identityStore = { isDisabled: async () => false },
  transactionRunner,
  authMethodTrustedIps = new InMemoryAuthMethodTrustedIps(),
  keyStore = new InMemoryKeyStore(),
  authSecret = "test-auth-secret",
  membershipService = { findEffectiveOrgMembership: async () => ({ isActive: true }) as never },
  actorContextService = { findActorOrg: async () => null },
  config = { maxMachineIdentityTokenAgeSeconds: 3600, legacyAccessTokenExpirationEnforcedAt: new Date(0) }
}: {
  accessTokenStore: TAccessTokenStore;
  revocationStore: TRevocationStore;
  identityStore?: Pick<TIdentityStore, "isDisabled">;
  transactionRunner: TTransactionRunner<TMachineIdentitiesStores>;
  authMethodTrustedIps?: TAuthMethodTrustedIps;
  keyStore?: TDomainKeyStore;
  authSecret?: string;
  membershipService?: Pick<TMembershipService, "findEffectiveOrgMembership">;
  actorContextService?: Pick<TActorContextService, "findActorOrg">;
  config?: TAccessTokenServiceConfig;
}) =>
  new AccessTokenService(
    accessTokenStore,
    revocationStore,
    identityStore,
    authMethodTrustedIps,
    transactionRunner,
    new RevocationCache(keyStore),
    new TokenUsesCache(keyStore),
    new TrustedIpCache(keyStore, 0),
    new AccessTokenSigner(authSecret),
    membershipService,
    actorContextService,
    config
  );
