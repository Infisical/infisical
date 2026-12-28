import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { ResourceLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";

import { AccessToken } from "../../models/access-token";
import { TrustedIpsSubject } from "../../models/access-token-policy";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { TokenAuth } from "../../models/token-auth";
import {
  TAccessTokenService,
  TAccessTokenStore,
  TAuthMethodAdminService,
  TIdentityLoginService,
  TIssuedAccessToken,
  TManagedIdentity
} from "../dependencies";
import { authMethodChange } from "../helpers/auth-method-change";
import {
  TTokenAuthService,
  TTokenAuthSettingsInput,
  TTokenAuthStore,
  TTokenAuthTokenWithIdentity,
  TTokenAuthWithOrg
} from "./dependencies";

export type TTokenAuthServiceDeps = {
  tokenAuthStore: Pick<TTokenAuthStore, "findByIdentityId">;
  accessTokenStore: Pick<TAccessTokenStore, "findForAuthMethod" | "listForAuthMethod">;
  identityLoginService: Pick<TIdentityLoginService, "resolveScope" | "recordLogin">;
  authMethodAdminService: TAuthMethodAdminService;
  accessTokenService: Pick<TAccessTokenService, "within" | "revokeToken">;
  licenseService: Pick<TLicenseService, "getResourceLimits">;
  config: { maxMachineIdentityTokenAgeSeconds: number };
};

const AUTH_METHOD = IdentityAuthMethod.TOKEN_AUTH;
const changeOf = authMethodChange(AUTH_METHOD);

// Token Auth has no login: an admin creates the identity's tokens, and only these are persisted.
export class TokenAuthService implements TTokenAuthService {
  constructor(private readonly deps: TTokenAuthServiceDeps) {}

  async attach({
    actor,
    identityId,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: TTokenAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TTokenAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to add token auth to identity with more privileged role"
    });
    if (managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "Failed to add Token Auth to already configured identity" });
    }

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit }
    });
    const tokenAuth = TokenAuth.create({ identityId, policy });

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Added),
      ({ stores }) => stores.tokenAuthStore.insert(tokenAuth)
    );
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async update({
    actor,
    identityId,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: Partial<TTokenAuthSettingsInput> & { actor: TActorContext; identityId: string }): Promise<TTokenAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to update token auth of identity with more privileged role"
    });
    const tokenAuth = await this.findConfig(managed, { readFrom: ReadFrom.Primary });
    if (!tokenAuth) throw new RuleViolationError({ message: "The identity does not have token auth" });

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit },
      existing: tokenAuth.policy
    });
    tokenAuth.update(policy);

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Updated),
      ({ stores }) => stores.tokenAuthStore.update(tokenAuth)
    );
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async get({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TTokenAuthWithOrg> {
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.Read
    });
    const tokenAuth = await this.findConfig(managed);
    if (!tokenAuth) throw new EntityNotFoundError({ message: "Token Auth configuration not found for identity" });
    return { ...tokenAuth.toJSON(), orgId: managed.orgId };
  }

  async revoke({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TTokenAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.RevokeAuth,
      baseMessage: "Failed to revoke token auth of identity with more privileged role"
    });
    if (!managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "The identity does not have Token Auth" });
    }

    const deleted = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Removed),
      async ({ stores }) => {
        const row = await stores.tokenAuthStore.deleteByIdentityId(identityId);
        if (!row) throw new RuleViolationError({ message: "The identity does not have Token Auth" });
        return row;
      }
    );
    return { ...deleted.toJSON(), orgId: managed.orgId };
  }

  async createToken({
    actor,
    identityId,
    name,
    organizationSlug
  }: {
    actor: TActorContext;
    identityId: string;
    name?: string;
    organizationSlug?: string;
  }) {
    const { authMethodAdminService, identityLoginService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.CreateToken,
      baseMessage: "Failed to create token for identity with more privileged role"
    });
    const tokenAuth = await this.findConfig(managed);
    if (!tokenAuth) throw new RuleViolationError({ message: "The identity does not have Token Auth" });

    const { identity } = managed;
    // A 400, not the 401 a disabled login gets: the caller here is the signed-in admin creating the token.
    if (identity.isDisabled) {
      throw new RuleViolationError({
        message: `Machine identity '${identity.name}' is disabled. Enable it before creating a token.`
      });
    }
    const scope = await identityLoginService.resolveScope({ identity, organizationSlug });
    const limits = await this.deps.licenseService.getResourceLimits(managed.orgId);
    const { accessToken, identityAccessToken } = await authMethodAdminService.runChange<TIssuedAccessToken>(
      {
        ...changeOf(managed, actor, IdentityAuthMethodChange.CredentialAdded),
        credential: (issued) => ({ id: issued.identityAccessToken.id, name })
      },
      async ({ tx, stores }) => {
        if (limits.max(ResourceLimit.TokenAuthTokensPerIdentity) !== null) {
          limits.assertWithin({
            limit: ResourceLimit.TokenAuthTokensPerIdentity,
            used: await stores.accessTokenStore.countLiveForAuthMethod({
              identityId: identity.id,
              authMethod: AUTH_METHOD
            }),
            describe: (max) =>
              `Machine identity '${identity.name}' already has the maximum of ${max} tokens. Revoke tokens you no longer use before creating another.`
          });
        }
        return this.deps.accessTokenService.within(tx).issuePersisted({
          identityId: identity.id,
          identityName: identity.name,
          authMethod: AUTH_METHOD,
          ...scope,
          policy: tokenAuth.policy,
          name: name ?? null
        });
      }
    );
    await identityLoginService.recordLogin({ identity, authMethod: AUTH_METHOD });

    return { accessToken, token: identityAccessToken.toJSON(), tokenAuth: tokenAuth.toJSON(), identity };
  }

  async listTokens({
    actor,
    identityId,
    offset,
    limit
  }: {
    actor: TActorContext;
    identityId: string;
    offset: number;
    limit: number;
  }) {
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.Read,
      guardInstanceAdmin: true
    });
    if (!managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "The identity does not have Token Auth" });
    }
    const { tokens, totalCount } = await this.deps.accessTokenStore.listForAuthMethod({
      identityId,
      authMethod: AUTH_METHOD,
      offset,
      limit
    });
    return { tokens: tokens.map((token) => token.toJSON()), totalCount, orgId: managed.orgId };
  }

  async getToken({ actor, tokenId }: { actor: TActorContext; tokenId: string }): Promise<TTokenAuthTokenWithIdentity> {
    const token = await this.findToken(tokenId);
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId: token.identityId,
      action: OrgPermissionIdentityActions.Read
    });
    this.assertHasTokenAuth(managed);
    return { token: token.toJSON(), identity: managed.identity, orgId: managed.orgId };
  }

  async updateToken({
    actor,
    tokenId,
    name
  }: {
    actor: TActorContext;
    tokenId: string;
    name?: string;
  }): Promise<TTokenAuthTokenWithIdentity> {
    const { authMethodAdminService } = this.deps;
    const token = await this.findToken(tokenId, { readFrom: ReadFrom.Primary });
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId: token.identityId,
      action: OrgPermissionIdentityActions.CreateToken,
      baseMessage: "Failed to update token for identity with more privileged role"
    });
    this.assertHasTokenAuth(managed);
    if (name !== undefined) token.rename(name);

    const stored = await authMethodAdminService.runChange(
      {
        ...changeOf(managed, actor, IdentityAuthMethodChange.CredentialUpdated),
        credential: { id: token.id, name: token.name }
      },
      ({ stores }) => stores.accessTokenStore.update(token)
    );
    return { token: stored.toJSON(), identity: managed.identity, orgId: managed.orgId };
  }

  async revokeToken({
    actor,
    tokenId
  }: {
    actor: TActorContext;
    tokenId: string;
  }): Promise<TTokenAuthTokenWithIdentity> {
    const { authMethodAdminService } = this.deps;
    const token = await this.deps.accessTokenStore.findForAuthMethod(
      { tokenId, authMethod: AUTH_METHOD, activeOnly: true },
      { readFrom: ReadFrom.Primary }
    );
    if (!token) throw new EntityNotFoundError({ message: `Token with ID ${tokenId} not found or already revoked` });
    const managed = await authMethodAdminService.assertCanAccess({
      actor,
      identityId: token.identityId,
      action: OrgPermissionIdentityActions.Edit,
      guardInstanceAdmin: true
    });
    const expiresAt = token.revocationMarkerExpiry({
      ceilingSeconds: this.deps.config.maxMachineIdentityTokenAgeSeconds
    });

    const stored = await authMethodAdminService.runChange(
      {
        ...changeOf(managed, actor, IdentityAuthMethodChange.CredentialRevoked),
        credential: { id: token.id, name: token.name }
      },
      async ({ stores }) => {
        const revoked = await stores.accessTokenStore.revoke(token.id);
        if (!revoked) throw new EntityNotFoundError({ message: `Token with ID ${token.id} not found` });
        return revoked;
      }
    );
    await this.deps.accessTokenService.revokeToken({ tokenId: token.id, identityId: token.identityId, expiresAt });
    return { token: stored.toJSON(), identity: managed.identity, orgId: managed.orgId };
  }

  private async findConfig(managed: TManagedIdentity, options?: TReadOptions) {
    if (!managed.authMethods.includes(AUTH_METHOD)) return null;
    return this.deps.tokenAuthStore.findByIdentityId(managed.identity.id, options);
  }

  private async findToken(tokenId: string, options?: TReadOptions): Promise<AccessToken> {
    const token = await this.deps.accessTokenStore.findForAuthMethod({ tokenId, authMethod: AUTH_METHOD }, options);
    if (!token) throw new EntityNotFoundError({ message: `Token with ID ${tokenId} not found` });
    return token;
  }

  // eslint-disable-next-line class-methods-use-this
  private assertHasTokenAuth(managed: TManagedIdentity): void {
    if (!managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "The identity does not have Token Auth" });
    }
  }
}
