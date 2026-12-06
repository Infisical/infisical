import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";

import { MissingTtlFallback, TrustedIpsSubject } from "../../models/access-token-policy";
import { AliCloudAuth } from "../../models/alicloud-auth";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { TAuthMethodAdminService, TIdentityLoginService, TLoginClient } from "../dependencies";
import { authMethodChange } from "../helpers/auth-method-change";
import {
  TAliCloudAuthService,
  TAliCloudAuthSettingsInput,
  TAliCloudAuthStore,
  TAliCloudAuthWithOrg,
  TAliCloudSignedRequest,
  TAliCloudStsClient
} from "./dependencies";

export type TAliCloudAuthServiceDeps = {
  aliCloudAuthStore: Pick<TAliCloudAuthStore, "findByIdentityId">;
  aliCloudStsClient: TAliCloudStsClient;
  identityLoginService: Pick<TIdentityLoginService, "login">;
  authMethodAdminService: TAuthMethodAdminService;
};

const AUTH_METHOD = IdentityAuthMethod.ALICLOUD_AUTH;
const changeOf = authMethodChange(AUTH_METHOD);

// Alibaba Cloud Auth: a caller proves a RAM user or role by signing an STS GetCallerIdentity request that we replay.
export class AliCloudAuthService implements TAliCloudAuthService {
  constructor(private readonly deps: TAliCloudAuthServiceDeps) {}

  async login({
    identityId,
    organizationSlug,
    client,
    ...signedRequest
  }: TAliCloudSignedRequest & { identityId: string; organizationSlug?: string; client: TLoginClient }) {
    const aliCloudAuth = await this.deps.aliCloudAuthStore.findByIdentityId(identityId);
    if (!aliCloudAuth) {
      throw new EntityNotFoundError({
        message: "Alibaba Cloud auth method not found for identity, did you configure Alibaba Cloud auth?"
      });
    }

    const issued = await this.deps.identityLoginService.login({
      identityId,
      authMethod: AUTH_METHOD,
      organizationSlug,
      policy: aliCloudAuth.policy,
      client,
      verify: async ({ identity }) => {
        const caller = await this.deps.aliCloudStsClient.getCallerIdentity({ identityId: identity.id, signedRequest });
        const refusal = aliCloudAuth.findCallerRefusal(caller);
        if (refusal) {
          throw new AuthenticationRefusedError({
            message: refusal.message,
            details: {
              reasonCode: refusal.reasonCode,
              identityId: identity.id,
              orgId: identity.orgId,
              identityName: identity.name
            }
          });
        }
        return {};
      }
    });
    return { ...issued, aliCloudAuth: aliCloudAuth.toJSON() };
  }

  async attach({
    actor,
    identityId,
    allowedArns,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: TAliCloudAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TAliCloudAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to add Alibaba Cloud auth to identity with more privileged role"
    });
    if (managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "Failed to add Alibaba Cloud Auth to already configured identity" });
    }

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit }
    });
    const aliCloudAuth = AliCloudAuth.create({ identityId, policy, allowedArns });

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Added),
      ({ stores }) => stores.aliCloudAuthStore.insert(aliCloudAuth)
    );
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async update({
    actor,
    identityId,
    allowedArns,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: Partial<Omit<TAliCloudAuthSettingsInput, "allowedArns">> &
    Pick<TAliCloudAuthSettingsInput, "allowedArns"> & {
      actor: TActorContext;
      identityId: string;
    }): Promise<TAliCloudAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to update Alibaba Cloud auth of identity with more privileged role"
    });
    const aliCloudAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.aliCloudAuthStore.findByIdentityId(identityId)
      : null;
    if (!aliCloudAuth) {
      throw new EntityNotFoundError({ message: "The identity does not have Alibaba Cloud Auth attached" });
    }

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit },
      existing: { policy: aliCloudAuth.policy, missingTtlFallback: MissingTtlFallback.ExistingTtl }
    });
    aliCloudAuth.update({ allowedArns }, policy);

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Updated),
      ({ stores }) => stores.aliCloudAuthStore.update(aliCloudAuth)
    );
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async get({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TAliCloudAuthWithOrg> {
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.Read
    });
    const aliCloudAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.aliCloudAuthStore.findByIdentityId(identityId)
      : null;
    if (!aliCloudAuth) {
      throw new RuleViolationError({ message: "The identity does not have Alibaba Cloud Auth attached" });
    }
    return { ...aliCloudAuth.toJSON(), orgId: managed.orgId };
  }

  async revoke({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TAliCloudAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.RevokeAuth,
      baseMessage: "Failed to revoke Alibaba Cloud auth of identity with more privileged role"
    });
    if (!managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "The identity does not have Alibaba Cloud auth" });
    }

    const deleted = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Removed),
      async ({ stores }) => {
        const row = await stores.aliCloudAuthStore.deleteByIdentityId(identityId);
        if (!row) throw new RuleViolationError({ message: "The identity does not have Alibaba Cloud auth" });
        return row;
      }
    );
    return { ...deleted.toJSON(), orgId: managed.orgId };
  }
}
