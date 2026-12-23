import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { ResourceLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";
import { logger } from "@app/lib/logger";

import { TrustedIpsSubject } from "../../models/access-token-policy";
import { ClientSecret } from "../../models/client-secret";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { UniversalAuth } from "../../models/universal-auth";
import {
  TAccessTokenService,
  TAuthMethodAdminService,
  TIdentityLoginService,
  TLockoutCache,
  TLockoutLockSettings,
  TLoginClient,
  TManagedIdentity
} from "../dependencies";
import { authMethodChange } from "../helpers/auth-method-change";
import {
  TClientSecretStore,
  TClientSecretUsageDebounceCache,
  TUniversalAuthService,
  TUniversalAuthSettingsInput,
  TUniversalAuthStore,
  TUniversalAuthWithOrg
} from "./dependencies";

export type TUniversalAuthServiceDeps = {
  universalAuthStore: Pick<TUniversalAuthStore, "findByIdentityId" | "findByClientId">;
  clientSecretStore: TClientSecretStore;
  clientSecretUsageDebounceCache: TClientSecretUsageDebounceCache;
  lockoutCache: TLockoutCache;
  identityLoginService: Pick<TIdentityLoginService, "login">;
  authMethodAdminService: TAuthMethodAdminService;
  accessTokenService: Pick<TAccessTokenService, "revokeAllForClientSecret">;
  licenseService: Pick<TLicenseService, "getResourceLimits">;
  config: { saltRounds: number };
};

const AUTH_METHOD = IdentityAuthMethod.UNIVERSAL_AUTH;
const changeOf = authMethodChange(AUTH_METHOD);
const LOCKOUT_LOCK: TLockoutLockSettings = { durationMs: 300, retryCount: 3, retryDelayMs: 300, retryJitterMs: 100 };
const LOCKED_MESSAGE = "This identity auth method is temporarily locked, please try again later";
const NO_UNIVERSAL_AUTH_MESSAGE = "The identity does not have universal auth";

const CLIENT_SECRET_PRUNE_BATCH_SIZE = 10000;
const CLIENT_SECRET_PRUNE_PAUSE_MS = 10;
const CLIENT_SECRET_PRUNE_MAX_CONSECUTIVE_FAILURES = 3;

// Universal Auth: a client ID and one of its client secrets, with a lockout after repeated wrong secrets.
export class UniversalAuthService implements TUniversalAuthService {
  constructor(private readonly deps: TUniversalAuthServiceDeps) {}

  async login({
    clientId,
    clientSecret,
    organizationSlug,
    client
  }: {
    clientId: string;
    clientSecret: string;
    organizationSlug?: string;
    client: TLoginClient & { ipAddress: string };
  }) {
    const universalAuth = await this.deps.universalAuthStore.findByClientId(clientId);
    if (!universalAuth) {
      throw new AuthenticationRefusedError({
        message: "Invalid credentials",
        details: { reasonCode: "client_id_not_found" }
      });
    }

    let matched: ClientSecret | undefined;
    const issued = await this.deps.identityLoginService.login({
      identityId: universalAuth.identityId,
      authMethod: AUTH_METHOD,
      organizationSlug,
      subOrganizationNoun: "name",
      policy: universalAuth.policy,
      client,
      verify: async ({ identity }) => {
        universalAuth.assertClientIpTrusted(client.ipAddress);
        matched = await this.verifyClientSecret(universalAuth, identity, clientSecret);
        const clientSecretId = matched.id;
        const countsEveryUse = matched.hasUsesLimit;
        return {
          clientSecretId,
          // A limited secret's count must stay exact; an unlimited one only shows it.
          onAuthorized: async () => {
            if (countsEveryUse || (await this.deps.clientSecretUsageDebounceCache.claim(clientSecretId))) {
              await this.deps.clientSecretStore.recordUse(clientSecretId);
            }
          }
        };
      }
    });
    return { ...issued, universalAuth: universalAuth.toJSON(), clientSecret: (matched as ClientSecret).toJSON() };
  }

  async attach({
    actor,
    identityId,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenPeriod,
    accessTokenTrustedIps,
    clientSecretTrustedIps,
    lockoutEnabled,
    lockoutThreshold,
    lockoutDurationSeconds,
    lockoutCounterResetSeconds
  }: TUniversalAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TUniversalAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to add universal auth to identity with more privileged role"
    });
    if (managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "Failed to add universal auth to already configured identity" });
    }

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.ServiceToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit, accessTokenPeriod }
    });
    const parsedClientSecretIps = await authMethodAdminService.parseTrustedIps({
      orgId: managed.orgId,
      trustedIps: clientSecretTrustedIps,
      subject: TrustedIpsSubject.ServiceToken
    });
    const universalAuth = UniversalAuth.create({
      identityId,
      policy,
      clientSecretTrustedIps: parsedClientSecretIps,
      lockout: { lockoutEnabled, lockoutThreshold, lockoutDurationSeconds, lockoutCounterResetSeconds }
    });

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Added),
      ({ stores }) => stores.universalAuthStore.insert(universalAuth)
    );
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async update({
    actor,
    identityId,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenPeriod,
    accessTokenTrustedIps,
    clientSecretTrustedIps,
    lockoutEnabled,
    lockoutThreshold,
    lockoutDurationSeconds,
    lockoutCounterResetSeconds
  }: Partial<TUniversalAuthSettingsInput> & {
    actor: TActorContext;
    identityId: string;
  }): Promise<TUniversalAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to update universal auth of identity with more privileged role"
    });
    const universalAuth = await this.findConfigRowFirst(managed, { readFrom: ReadFrom.Primary });

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.ServiceToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit, accessTokenPeriod },
      existing: universalAuth.policy
    });
    const parsedClientSecretIps = clientSecretTrustedIps
      ? await authMethodAdminService.parseTrustedIps({
          orgId: managed.orgId,
          trustedIps: clientSecretTrustedIps,
          subject: TrustedIpsSubject.ServiceToken
        })
      : undefined;
    universalAuth.update(
      {
        clientSecretTrustedIps: parsedClientSecretIps,
        lockout: { lockoutEnabled, lockoutThreshold, lockoutDurationSeconds, lockoutCounterResetSeconds }
      },
      policy
    );

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Updated),
      ({ stores }) => stores.universalAuthStore.update(universalAuth)
    );
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async get({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TUniversalAuthWithOrg> {
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.Read
    });
    const universalAuth = await this.findConfigRowFirst(managed);
    return { ...universalAuth.toJSON(), orgId: managed.orgId };
  }

  async revoke({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TUniversalAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.RevokeAuth,
      baseMessage: "Failed to revoke universal auth of identity with more privileged role"
    });
    this.assertHasUniversalAuth(managed);

    const deleted = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Removed),
      async ({ stores }) => {
        const row = await stores.universalAuthStore.deleteByIdentityId(identityId);
        if (!row) throw new RuleViolationError({ message: NO_UNIVERSAL_AUTH_MESSAGE });
        return row;
      }
    );
    return { ...deleted.toJSON(), orgId: managed.orgId };
  }

  async createClientSecret({
    actor,
    identityId,
    description,
    numUsesLimit,
    ttl
  }: {
    actor: TActorContext;
    identityId: string;
    description: string;
    numUsesLimit: number;
    ttl: number;
  }) {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.CreateToken,
      baseMessage: "Failed to create client secret for identity with more privileged role"
    });
    const universalAuth = await this.findConfig(managed);

    const { clientSecret, secret } = await ClientSecret.generate({
      universalAuthId: universalAuth.id,
      description,
      numUsesLimit,
      ttlSeconds: ttl,
      saltRounds: this.deps.config.saltRounds
    });
    const limits = await this.deps.licenseService.getResourceLimits(managed.orgId);
    const stored = await authMethodAdminService.runChange(
      {
        ...changeOf(managed, actor, IdentityAuthMethodChange.CredentialAdded),
        credential: { id: clientSecret.id, name: clientSecret.displayName }
      },
      async ({ stores }) => {
        if (limits.max(ResourceLimit.UniversalAuthClientSecretsPerIdentity) !== null) {
          limits.assertWithin({
            limit: ResourceLimit.UniversalAuthClientSecretsPerIdentity,
            used: await stores.clientSecretStore.countLive({ universalAuthId: universalAuth.id }),
            describe: (max) =>
              `Machine identity '${managed.identity.name}' already has the maximum of ${max} client secrets. Revoke client secrets you no longer use before creating another.`
          });
        }
        return stores.clientSecretStore.insert(clientSecret);
      }
    );
    return { clientSecret: secret, clientSecretData: stored.toJSON(), orgId: managed.orgId };
  }

  async listClientSecrets({ actor, identityId }: { actor: TActorContext; identityId: string }) {
    const managed = await this.deps.authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.GetToken,
      baseMessage: "Failed to get identity client secret with more privileged role",
      guardInstanceAdmin: false
    });
    const universalAuth = await this.findConfig(managed);
    const clientSecrets = await this.deps.clientSecretStore.listActive({ universalAuthId: universalAuth.id });
    return { clientSecrets: clientSecrets.map((secret) => secret.toJSON()), orgId: managed.orgId };
  }

  async getClientSecret({
    actor,
    identityId,
    clientSecretId
  }: {
    actor: TActorContext;
    identityId: string;
    clientSecretId: string;
  }) {
    const managed = await this.deps.authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.GetToken,
      baseMessage: "Failed to read identity client secret of identity with more privileged role",
      guardInstanceAdmin: false
    });
    const clientSecret = await this.findClientSecret(managed, clientSecretId);
    return { ...clientSecret.toJSON(), identityId, orgId: managed.orgId };
  }

  async revokeClientSecret({
    actor,
    identityId,
    clientSecretId
  }: {
    actor: TActorContext;
    identityId: string;
    clientSecretId: string;
  }) {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.DeleteToken,
      baseMessage: "Failed to revoke identity client secret with more privileged role"
    });
    const clientSecret = await this.findClientSecret(managed, clientSecretId);

    // The marker goes in before the secret is flagged: if the flag fails, its tokens are already refused and a retry
    // flags it again; the other way round would leave a flagged secret whose tokens still authenticate.
    await this.deps.accessTokenService.revokeAllForClientSecret({ identityId, clientSecretId });
    clientSecret.revoke();
    const stored = await authMethodAdminService.runChange(
      {
        ...changeOf(managed, actor, IdentityAuthMethodChange.CredentialRevoked),
        credential: { id: clientSecret.id, name: clientSecret.displayName }
      },
      async ({ stores }) => {
        const row = await stores.clientSecretStore.update(clientSecret);
        if (!row) throw new EntityNotFoundError({ message: `Failed to find identity with ID ${identityId}` });
        return row;
      }
    );
    return { ...stored.toJSON(), identityId, orgId: managed.orgId };
  }

  async clearLockouts({ actor, identityId }: { actor: TActorContext; identityId: string }) {
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.Edit,
      guardInstanceAdmin: true
    });
    this.assertHasUniversalAuth(managed);
    const deleted = await this.deps.lockoutCache.clearForAuthMethod({ identityId, authMethod: AUTH_METHOD });
    return { deleted, identityId, orgId: managed.orgId };
  }

  async clientIdExists(clientId: string): Promise<boolean> {
    return Boolean(await this.deps.universalAuthStore.findByClientId(clientId));
  }

  async pruneExpiredClientSecrets(): Promise<number> {
    logger.info("daily-resource-cleanup: remove expired universal auth client secret started");
    let deleted = 0;
    let lastBatch = 0;
    let consecutiveFailures = 0;
    do {
      try {
        // eslint-disable-next-line no-await-in-loop
        lastBatch = await this.deps.clientSecretStore.deleteExpiredBatch(CLIENT_SECRET_PRUNE_BATCH_SIZE);
        deleted += lastBatch;
        consecutiveFailures = 0;
      } catch (error) {
        lastBatch = 0;
        consecutiveFailures += 1;
        logger.error(error, "Failed to delete client secret on pruning");
      }
      // A pause between batches gives the database room to breathe.
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, CLIENT_SECRET_PRUNE_PAUSE_MS);
      });
    } while (
      lastBatch > 0 ||
      (consecutiveFailures > 0 && consecutiveFailures < CLIENT_SECRET_PRUNE_MAX_CONSECUTIVE_FAILURES)
    );
    logger.info("daily-resource-cleanup: remove expired universal auth client secret completed");
    return deleted;
  }

  // Refuses a locked client ID before hashing, and counts a wrong secret under the lockout's lock, re-reading the
  // count there so concurrent failures are not lost.
  private async verifyClientSecret(
    universalAuth: UniversalAuth,
    identity: Identity,
    secret: string
  ): Promise<ClientSecret> {
    const { lockoutCache, clientSecretStore } = this.deps;
    const { lockoutPolicy, lockoutSelector } = universalAuth;
    const lockout = await lockoutCache.find(lockoutSelector);
    if (lockoutPolicy.refuses(lockout)) {
      throw identity.loginRefusal({ message: LOCKED_MESSAGE, reasonCode: "temporarily_locked" });
    }

    const candidates = await clientSecretStore.listActive({
      universalAuthId: universalAuth.id,
      prefix: ClientSecret.prefixOf(secret)
    });
    let matched: ClientSecret | undefined;
    for (const candidate of candidates) {
      // eslint-disable-next-line no-await-in-loop
      if (await candidate.matches(secret)) {
        matched = candidate;
        break;
      }
    }

    if (!matched) {
      if (lockoutPolicy.isEnabled) {
        await lockoutCache.withLock(lockoutSelector, LOCKOUT_LOCK, async () => {
          const latest = await lockoutCache.find(lockoutSelector);
          if (latest?.lockedOut) {
            throw identity.loginRefusal({ message: LOCKED_MESSAGE, reasonCode: "temporarily_locked" });
          }
          const { state, expiryInSeconds } = lockoutPolicy.recordFailure(latest);
          await lockoutCache.save(lockoutSelector, state, expiryInSeconds);
        });
      }
      throw identity.loginRefusal({ message: "Invalid credentials", reasonCode: "invalid_client_secret" });
    }
    if (lockout) await lockoutCache.clear(lockoutSelector);

    const refusal = matched.findLoginRefusal();
    if (refusal) {
      matched.revoke();
      await clientSecretStore.update(matched);
      throw identity.loginRefusal(refusal);
    }
    return matched;
  }

  private async findConfig(managed: TManagedIdentity): Promise<UniversalAuth> {
    this.assertHasUniversalAuth(managed);
    return this.loadConfig(managed);
  }

  // Get and update look the row up before checking the identity's auth methods, so a missing config is a 404 there
  // and a 400 everywhere else, as in the legacy API.
  private async findConfigRowFirst(managed: TManagedIdentity, options?: TReadOptions): Promise<UniversalAuth> {
    const universalAuth = await this.loadConfig(managed, options);
    this.assertHasUniversalAuth(managed);
    return universalAuth;
  }

  private async loadConfig(managed: TManagedIdentity, options?: TReadOptions): Promise<UniversalAuth> {
    const universalAuth = await this.deps.universalAuthStore.findByIdentityId(managed.identity.id, options);
    if (!universalAuth) {
      throw new EntityNotFoundError({
        message: `Failed to find universal auth for identity with ID ${managed.identity.id}`
      });
    }
    return universalAuth;
  }

  private async findClientSecret(managed: TManagedIdentity, clientSecretId: string): Promise<ClientSecret> {
    const universalAuth = await this.findConfig(managed);
    const clientSecret = await this.deps.clientSecretStore.findById({
      id: clientSecretId,
      universalAuthId: universalAuth.id
    });
    if (!clientSecret) {
      throw new EntityNotFoundError({ message: `Failed to find identity with ID ${managed.identity.id}` });
    }
    return clientSecret;
  }

  // eslint-disable-next-line class-methods-use-this
  private assertHasUniversalAuth(managed: TManagedIdentity): void {
    if (!managed.authMethods.includes(AUTH_METHOD))
      throw new RuleViolationError({ message: NO_UNIVERSAL_AUTH_MESSAGE });
  }
}
