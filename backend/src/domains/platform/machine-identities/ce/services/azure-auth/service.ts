import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";

import { MissingTtlFallback, TrustedIpsSubject } from "../../models/access-token-policy";
import { AzureAuth } from "../../models/azure-auth";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { TAuthMethodAdminService, TIdentityLoginService, TLoginClient } from "../dependencies";
import { authMethodChange } from "../helpers/auth-method-change";
import {
  TAzureAuthService,
  TAzureAuthSettingsInput,
  TAzureAuthStore,
  TAzureAuthWithOrg,
  TAzureIdentityClient
} from "./dependencies";

export type TAzureAuthServiceDeps = {
  azureAuthStore: Pick<TAzureAuthStore, "findByIdentityId">;
  azureIdentityClient: TAzureIdentityClient;
  identityLoginService: Pick<TIdentityLoginService, "login">;
  authMethodAdminService: TAuthMethodAdminService;
};

const AUTH_METHOD = IdentityAuthMethod.AZURE_AUTH;
const changeOf = authMethodChange(AUTH_METHOD);

// Azure Auth: a caller proves a service principal with a managed identity token issued by the configured tenant.
export class AzureAuthService implements TAzureAuthService {
  constructor(private readonly deps: TAzureAuthServiceDeps) {}

  async login({
    identityId,
    jwt,
    organizationSlug,
    client
  }: {
    identityId: string;
    jwt: string;
    organizationSlug?: string;
    client: TLoginClient;
  }) {
    const azureAuth = await this.deps.azureAuthStore.findByIdentityId(identityId);
    if (!azureAuth) {
      throw new EntityNotFoundError({
        message: "Azure auth method not found for identity, did you configure Azure Auth?"
      });
    }

    const issued = await this.deps.identityLoginService.login({
      identityId,
      authMethod: AUTH_METHOD,
      organizationSlug,
      policy: azureAuth.policy,
      client,
      verify: async ({ identity }) => {
        const caller = await this.deps.azureIdentityClient.verifyToken({
          tenantId: azureAuth.tenantId,
          resource: azureAuth.resource,
          jwt
        });
        const refusal = azureAuth.findCallerRefusal(caller);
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
    return { ...issued, azureAuth: azureAuth.toJSON() };
  }

  async attach({
    actor,
    identityId,
    tenantId,
    resource,
    allowedServicePrincipalIds,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: TAzureAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TAzureAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to add azure auth to identity with more privileged role"
    });
    if (managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "Failed to add Azure Auth to already configured identity" });
    }

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit }
    });
    const azureAuth = AzureAuth.create({ identityId, policy, tenantId, resource, allowedServicePrincipalIds });

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Added),
      ({ stores }) => stores.azureAuthStore.insert(azureAuth)
    );
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async update({
    actor,
    identityId,
    tenantId,
    resource,
    allowedServicePrincipalIds,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: Partial<TAzureAuthSettingsInput> & { actor: TActorContext; identityId: string }): Promise<TAzureAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to update azure auth of identity with more privileged role"
    });
    const azureAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.azureAuthStore.findByIdentityId(identityId)
      : null;
    if (!azureAuth) throw new RuleViolationError({ message: "Failed to update Azure Auth" });

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit },
      existing: { policy: azureAuth.policy, missingTtlFallback: MissingTtlFallback.ExistingMaxTtl }
    });
    azureAuth.update({ tenantId, resource, allowedServicePrincipalIds }, policy);

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Updated),
      ({ stores }) => stores.azureAuthStore.update(azureAuth)
    );
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async get({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TAzureAuthWithOrg> {
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.Read
    });
    const azureAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.azureAuthStore.findByIdentityId(identityId)
      : null;
    if (!azureAuth) throw new RuleViolationError({ message: "The identity does not have Azure Auth attached" });
    return { ...azureAuth.toJSON(), orgId: managed.orgId };
  }

  async revoke({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TAzureAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.RevokeAuth,
      baseMessage: "Failed to revoke azure auth of identity with more privileged role"
    });
    if (!managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "The identity does not have azure auth" });
    }

    const deleted = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Removed),
      async ({ stores }) => {
        const row = await stores.azureAuthStore.deleteByIdentityId(identityId);
        if (!row) throw new RuleViolationError({ message: "The identity does not have azure auth" });
        return row;
      }
    );
    return { ...deleted.toJSON(), orgId: managed.orgId };
  }
}
