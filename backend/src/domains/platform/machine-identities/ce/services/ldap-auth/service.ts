import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";
import { blockLocalAndPrivateIpAddresses } from "@app/lib/validator";

import { MissingTtlFallback, TrustedIpsSubject } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { LdapAuth, TLdapUser } from "../../models/ldap-auth";
import {
  AuthTemplateMethod,
  TAuthMethodAdminService,
  TAuthTemplateLinks,
  TIdentityLdapClient,
  TIdentityLoginService,
  TIdentityStore,
  TLinkedAuthTemplate,
  TLockoutCache,
  TLockoutLockSettings,
  TLoginClient
} from "../dependencies";
import { authMethodChange } from "../helpers/auth-method-change";
import {
  TLdapAuthenticate,
  TLdapAuthService,
  TLdapAuthSettingsInput,
  TLdapAuthStore,
  TLdapAuthUpdateInput,
  TLdapAuthWithOrg
} from "./dependencies";

export type TLdapAuthServiceDeps = {
  ldapAuthStore: Pick<TLdapAuthStore, "findByIdentityId">;
  identityStore: Pick<TIdentityStore, "findById">;
  ldapClient: TIdentityLdapClient;
  authTemplateLinks: TAuthTemplateLinks;
  kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">;
  licenseService: Pick<TLicenseService, "getPlan">;
  lockoutCache: TLockoutCache;
  identityLoginService: Pick<TIdentityLoginService, "login">;
  authMethodAdminService: TAuthMethodAdminService;
};

const AUTH_METHOD = IdentityAuthMethod.LDAP_AUTH;
const changeOf = authMethodChange(AUTH_METHOD);
const LOCKOUT_LOCK: TLockoutLockSettings = { durationMs: 500, retryCount: 10, retryDelayMs: 300, retryJitterMs: 100 };
const LOCKED_MESSAGE = "This identity auth method is temporarily locked, please try again later";
const CONNECTION_FAILED_MESSAGE =
  "Failed to connect to LDAP server. Please ensure that the LDAP server is running and your credentials are correct.";

type TCipher = Awaited<ReturnType<TKmsDataKeyService["createCipherPairWithDataKey"]>>;

const encrypt = (cipher: TCipher, plainText: string): Buffer =>
  cipher.encryptor({ plainText: Buffer.from(plainText) }).cipherTextBlob;

const decrypt = (cipher: TCipher, cipherTextBlob: Buffer): string => cipher.decryptor({ cipherTextBlob }).toString();

const decryptOptional = (cipher: TCipher, cipherTextBlob: Buffer | null): string | undefined =>
  cipherTextBlob ? decrypt(cipher, cipherTextBlob) : undefined;

// The connection a template supplies; a template stores every field as text.
type TLdapConnectionFields = {
  url?: string;
  bindDN?: string;
  bindPass?: string;
  searchBase?: string;
  ldapCaCertificate?: string;
};

const refusalDetails = (identity: Identity, reasonCode: string) => ({
  reasonCode,
  identityId: identity.id,
  orgId: identity.orgId,
  identityName: identity.name
});

// A failed bind is what the lockout counts: passport's own refusal or an error that answers 401.
const isRefusedBind = (error: unknown) =>
  error instanceof AuthenticationRefusedError || (error as { status?: unknown } | null)?.status === 401;

const connectionFieldsOf = (template: TLinkedAuthTemplate): TLdapConnectionFields => {
  const text = (key: string) => {
    const value = template.fields[key];
    return typeof value === "string" ? value : undefined;
  };
  return {
    url: text("url"),
    bindDN: text("bindDN"),
    bindPass: text("bindPass"),
    searchBase: text("searchBase"),
    ldapCaCertificate: text("ldapCaCertificate")
  };
};

// LDAP Auth: a directory user's username and password, checked by binding to the identity's LDAP server, with a
// lockout per username after repeated failures.
export class LdapAuthService implements TLdapAuthService {
  constructor(private readonly deps: TLdapAuthServiceDeps) {}

  async login({
    identityId,
    username,
    organizationSlug,
    client,
    authenticate
  }: {
    identityId: string;
    username: string;
    organizationSlug?: string;
    client: TLoginClient;
    authenticate: TLdapAuthenticate;
  }) {
    const identity = await this.deps.identityStore.findById(identityId);
    if (!identity) throw new EntityNotFoundError({ message: `Identity with ID '${identityId}' not found` });
    const ldapAuth = await this.deps.ldapAuthStore.findByIdentityId(identityId);
    if (!ldapAuth) throw new EntityNotFoundError({ message: `LDAP auth with ID '${identityId}' not found` });

    const cipher = await this.$cipherFor(identity.orgId);
    let ldapUser: TLdapUser | undefined;
    const issued = await this.deps.identityLoginService.login({
      identityId,
      authMethod: AUTH_METHOD,
      organizationSlug,
      policy: ldapAuth.policy,
      client,
      verify: async ({ identity: verified }) => {
        ldapUser = await this.$bindUnderLockout(ldapAuth, verified, username, async () => {
          const caCert = decryptOptional(cipher, ldapAuth.encryptedLdapCaCertificate);
          // Legacy pinned inside passport's options callback, which turns any error into a failed login, so a refused
          // address or a host that does not resolve counts toward the lockout and answers "Invalid credentials".
          const target = await this.deps.ldapClient
            .pinTarget(ldapAuth.url, caCert ? { ca: [caCert] } : undefined)
            .catch(() => {
              throw new AuthenticationRefusedError({ message: "LDAP authentication failed" });
            });
          const user = await authenticate({
            url: target.url,
            bindDN: decrypt(cipher, ldapAuth.encryptedBindDN),
            bindCredentials: decrypt(cipher, ldapAuth.encryptedBindPass),
            searchBase: ldapAuth.searchBase,
            searchFilter: ldapAuth.searchFilter,
            ...(target.tlsOptions ? { tlsOptions: target.tlsOptions } : {})
          });
          const refusal = ldapAuth.findUserRefusal(user);
          if (refusal) throw new AuthenticationRefusedError({ message: refusal });
          return user;
        });

        const plan = await this.deps.licenseService.getPlan(verified.orgId);
        if (!plan.has(PlanFeature.Ldap)) {
          throw new RuleViolationError({
            message:
              "Failed to login to identity due to plan restriction. Upgrade plan to login to use LDAP authentication."
          });
        }
        return {};
      }
    });
    return { ...issued, ldapAuth: ldapAuth.toJSON(), ldapUser: ldapUser as TLdapUser };
  }

  async attach({
    actor,
    identityId,
    templateId,
    url,
    bindDN,
    bindPass,
    searchBase,
    searchFilter,
    ldapCaCertificate,
    allowedFields,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps,
    lockoutEnabled,
    lockoutThreshold,
    lockoutDurationSeconds,
    lockoutCounterResetSeconds
  }: TLdapAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TLdapAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to add LDAP auth to identity with more privileged role"
    });
    if (managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "Failed to add LDAP Auth to already configured identity" });
    }
    if (url) await blockLocalAndPrivateIpAddresses(url);
    await this.$assertPlanHasLdap(
      managed.orgId,
      "Failed to add LDAP Auth to identity due to plan restriction. Upgrade plan to add LDAP Auth."
    );

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit }
    });

    const template = templateId ? await this.$resolveTemplate(actor, managed.orgId, templateId) : undefined;
    let connection: { url: string; bindDN: string; bindPass: string; searchBase: string; ldapCaCertificate?: string };
    if (template) {
      const fields = connectionFieldsOf(template);
      if (!fields.bindDN || !fields.bindPass || !fields.searchBase || !fields.url) {
        throw new RuleViolationError({
          message: `LDAP auth template '${template.name}' is missing a bind DN, bind password, search base, or URL. Update the template before attaching it to an identity.`
        });
      }
      connection = {
        url: fields.url,
        bindDN: fields.bindDN,
        bindPass: fields.bindPass,
        searchBase: fields.searchBase,
        ldapCaCertificate: fields.ldapCaCertificate
      };
    } else {
      if (!bindDN || !bindPass || !searchBase || !url) {
        throw new RuleViolationError({ message: "Invalid request. Missing bind DN, bind pass, search base, or URL." });
      }
      connection = { url, bindDN, bindPass, searchBase, ldapCaCertificate };
    }

    const cipher = await this.$cipherFor(managed.orgId);
    const ldapAuth = LdapAuth.create({
      identityId,
      policy,
      lockout: { lockoutEnabled, lockoutThreshold, lockoutDurationSeconds, lockoutCounterResetSeconds },
      url: connection.url,
      searchBase: connection.searchBase,
      searchFilter,
      encryptedBindDN: encrypt(cipher, connection.bindDN),
      encryptedBindPass: encrypt(cipher, connection.bindPass),
      encryptedLdapCaCertificate: connection.ldapCaCertificate ? encrypt(cipher, connection.ldapCaCertificate) : null,
      allowedFields: allowedFields ?? null,
      templateId: templateId ?? null
    });
    await this.$assertConnects({
      url: connection.url,
      bindDN: connection.bindDN,
      bindPass: connection.bindPass,
      caCert: connection.ldapCaCertificate || ""
    });

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Added),
      async ({ stores, tx }) => {
        if (template) await this.deps.authTemplateLinks.within(tx).assertUnchangedForLink(template);
        return stores.ldapAuthStore.insert(ldapAuth);
      }
    );
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async update({
    actor,
    identityId,
    templateId,
    url,
    bindDN,
    bindPass,
    searchBase,
    searchFilter,
    allowedFields,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps,
    lockoutEnabled,
    lockoutThreshold,
    lockoutDurationSeconds,
    lockoutCounterResetSeconds
  }: TLdapAuthUpdateInput & { actor: TActorContext; identityId: string }): Promise<TLdapAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to update LDAP auth of identity with more privileged role"
    });
    const ldapAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.ldapAuthStore.findByIdentityId(identityId)
      : null;
    if (!ldapAuth) throw new EntityNotFoundError({ message: "The identity does not have LDAP Auth attached" });
    if (url) await blockLocalAndPrivateIpAddresses(url);
    await this.$assertPlanHasLdap(
      managed.orgId,
      "Failed to update LDAP Auth due to plan restriction. Upgrade plan to update LDAP Auth."
    );

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit },
      existing: { policy: ldapAuth.policy, missingTtlFallback: MissingTtlFallback.ExistingTtl }
    });

    const template = templateId ? await this.$resolveTemplate(actor, managed.orgId, templateId) : undefined;
    const connection: TLdapConnectionFields = template
      ? connectionFieldsOf(template)
      : { url, bindDN, bindPass, searchBase };
    ldapAuth.assertMayMoveTo({ url: connection.url, bindPass: connection.bindPass, templateName: template?.name });

    const cipher = await this.$cipherFor(managed.orgId);
    const storedCaCertificate = decryptOptional(cipher, ldapAuth.encryptedLdapCaCertificate);
    await this.$assertConnects({
      url: connection.url || ldapAuth.url,
      bindDN: connection.bindDN || decrypt(cipher, ldapAuth.encryptedBindDN),
      bindPass: connection.bindPass || decrypt(cipher, ldapAuth.encryptedBindPass),
      caCert: connection.ldapCaCertificate || storedCaCertificate || ""
    });

    ldapAuth.update(
      {
        url: connection.url,
        searchBase: connection.searchBase,
        searchFilter,
        encryptedBindDN: connection.bindDN ? encrypt(cipher, connection.bindDN) : undefined,
        encryptedBindPass: connection.bindPass ? encrypt(cipher, connection.bindPass) : undefined,
        encryptedLdapCaCertificate: connection.ldapCaCertificate
          ? encrypt(cipher, connection.ldapCaCertificate)
          : undefined,
        allowedFields,
        templateId: template?.id ?? null,
        lockout: { lockoutEnabled, lockoutThreshold, lockoutDurationSeconds, lockoutCounterResetSeconds }
      },
      policy
    );

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Updated),
      async ({ stores, tx }) => {
        if (template) await this.deps.authTemplateLinks.within(tx).assertUnchangedForLink(template);
        return stores.ldapAuthStore.update(ldapAuth);
      }
    );
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async get({
    actor,
    identityId
  }: {
    actor: TActorContext;
    identityId: string;
  }): Promise<TLdapAuthWithOrg & { bindDN: string; ldapCaCertificate?: string }> {
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.Read
    });
    const ldapAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.ldapAuthStore.findByIdentityId(identityId)
      : null;
    if (!ldapAuth) throw new RuleViolationError({ message: "The identity does not have LDAP Auth attached" });

    const cipher = await this.$cipherFor(managed.orgId);
    return {
      ...ldapAuth.toJSON(),
      orgId: managed.orgId,
      bindDN: decrypt(cipher, ldapAuth.encryptedBindDN),
      ldapCaCertificate: decryptOptional(cipher, ldapAuth.encryptedLdapCaCertificate)
    };
  }

  async revoke({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TLdapAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.RevokeAuth,
      baseMessage: "Failed to revoke LDAP auth of identity with more privileged role"
    });
    if (!managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "The identity does not have LDAP Auth attached" });
    }

    const deleted = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Removed),
      async ({ stores }) => {
        const row = await stores.ldapAuthStore.deleteByIdentityId(identityId);
        if (!row) throw new RuleViolationError({ message: "The identity does not have LDAP Auth attached" });
        return row;
      }
    );
    return { ...deleted.toJSON(), orgId: managed.orgId };
  }

  async clearLockouts({ actor, identityId }: { actor: TActorContext; identityId: string }) {
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.Edit
    });
    if (!managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "The identity does not have ldap auth" });
    }
    const deleted = await this.deps.lockoutCache.clearForAuthMethod({ identityId, authMethod: AUTH_METHOD });
    return { deleted, identityId, orgId: managed.orgId };
  }

  // Refuses a locked username before binding, and counts a refused bind under the lockout's lock, re-reading the count
  // there so concurrent failures are not lost. A refused bind always answers "Invalid credentials", whatever the
  // directory said, so a caller cannot tell an unknown user from a wrong password.
  private async $bindUnderLockout(
    ldapAuth: LdapAuth,
    identity: Identity,
    username: string,
    bind: () => Promise<TLdapUser>
  ): Promise<TLdapUser> {
    const { lockoutCache } = this.deps;
    const { lockoutPolicy } = ldapAuth;
    const lockoutSelector = ldapAuth.lockoutSelector(username);
    const lockout = await lockoutCache.find(lockoutSelector);
    if (lockoutPolicy.refuses(lockout)) {
      throw new AuthenticationRefusedError({
        message: LOCKED_MESSAGE,
        details: refusalDetails(identity, "temporarily_locked")
      });
    }

    let user: TLdapUser;
    try {
      user = await bind();
    } catch (error) {
      if (!isRefusedBind(error)) throw error;
      if (lockoutPolicy.isEnabled) {
        await lockoutCache.withLock(lockoutSelector, LOCKOUT_LOCK, async () => {
          const latest = await lockoutCache.find(lockoutSelector);
          if (latest?.lockedOut) {
            throw new AuthenticationRefusedError({
              message: LOCKED_MESSAGE,
              details: refusalDetails(identity, "temporarily_locked")
            });
          }
          const { state, expiryInSeconds } = lockoutPolicy.recordFailure(latest);
          await lockoutCache.save(lockoutSelector, state, expiryInSeconds);
        });
      }
      throw new AuthenticationRefusedError({
        message: "Invalid credentials",
        details: refusalDetails(identity, "invalid_credentials")
      });
    }
    if (lockout) await lockoutCache.clear(lockoutSelector);
    return user;
  }

  private $resolveTemplate(actor: TActorContext, orgId: string, templateId: string) {
    return this.deps.authTemplateLinks.resolveForLink({
      actor,
      orgId,
      templateId,
      authMethod: AuthTemplateMethod.Ldap,
      notFoundLabel: "LDAP"
    });
  }

  private async $assertPlanHasLdap(orgId: string, message: string): Promise<void> {
    const plan = await this.deps.licenseService.getPlan(orgId);
    if (!plan.has(PlanFeature.Ldap)) throw new RuleViolationError({ message });
  }

  private async $assertConnects(server: { url: string; bindDN: string; bindPass: string; caCert: string }) {
    const isConnected = await this.deps.ldapClient.testConnection(server);
    if (!isConnected) throw new RuleViolationError({ message: CONNECTION_FAILED_MESSAGE });
  }

  private $cipherFor(orgId: string): Promise<TCipher> {
    return this.deps.kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.Organization, orgId });
  }
}
