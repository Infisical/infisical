import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";
import { logger } from "@app/lib/logger";

import { MissingTtlFallback, TrustedIpsSubject } from "../../models/access-token-policy";
import { GcpAuth } from "../../models/gcp-auth";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { TAuthMethodAdminService, TIdentityLoginService, TLoginClient } from "../dependencies";
import { authMethodChange } from "../helpers/auth-method-change";
import {
  TGcpAuthService,
  TGcpAuthSettingsInput,
  TGcpAuthStore,
  TGcpAuthWithOrg,
  TGcpIdentityClient
} from "./dependencies";

export type TGcpAuthServiceDeps = {
  gcpAuthStore: Pick<TGcpAuthStore, "findByIdentityId">;
  gcpIdentityClient: TGcpIdentityClient;
  identityLoginService: Pick<TIdentityLoginService, "login">;
  authMethodAdminService: TAuthMethodAdminService;
};

const AUTH_METHOD = IdentityAuthMethod.GCP_AUTH;
const changeOf = authMethodChange(AUTH_METHOD);

// GCP Auth: a caller proves a service account with a GCE instance ID token or a signed IAM JWT for the identity.
export class GcpAuthService implements TGcpAuthService {
  constructor(private readonly deps: TGcpAuthServiceDeps) {}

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
    const gcpAuth = await this.deps.gcpAuthStore.findByIdentityId(identityId);
    if (!gcpAuth) {
      throw new EntityNotFoundError({ message: "GCP auth method not found for identity, did you configure GCP auth?" });
    }

    const issued = await this.deps.identityLoginService.login({
      identityId,
      authMethod: AUTH_METHOD,
      organizationSlug,
      policy: gcpAuth.policy,
      client,
      verify: async ({ identity }) => {
        if (!gcpAuth.hasTrustBinding()) {
          logger.warn(`GCP Auth Login: identity has no trust binding, allowing [identity-id=${identity.id}]`);
        }
        const caller = await this.deps.gcpIdentityClient.verifyToken({ type: gcpAuth.type, audience: identityId, jwt });
        const refusal = gcpAuth.findCallerRefusal(caller);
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
    return { ...issued, gcpAuth: gcpAuth.toJSON() };
  }

  async attach({
    actor,
    identityId,
    type,
    allowedServiceAccounts,
    allowedProjects,
    allowedZones,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: TGcpAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TGcpAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to add gcp auth to identity with more privileged role"
    });
    if (managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "Failed to add GCP Auth to already configured identity" });
    }

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit }
    });
    const gcpAuth = GcpAuth.create({
      identityId,
      policy,
      type,
      allowedServiceAccounts,
      allowedProjects,
      allowedZones
    });

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Added),
      ({ stores }) => stores.gcpAuthStore.insert(gcpAuth)
    );
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async update({
    actor,
    identityId,
    type,
    allowedServiceAccounts,
    allowedProjects,
    allowedZones,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: Partial<TGcpAuthSettingsInput> & { actor: TActorContext; identityId: string }): Promise<TGcpAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to update gcp auth of identity with more privileged role"
    });
    const gcpAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.gcpAuthStore.findByIdentityId(identityId)
      : null;
    if (!gcpAuth) throw new RuleViolationError({ message: "Failed to update GCP Auth" });

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit },
      existing: { policy: gcpAuth.policy, missingTtlFallback: MissingTtlFallback.ExistingMaxTtl }
    });
    gcpAuth.update({ type, allowedServiceAccounts, allowedProjects, allowedZones }, policy);

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Updated),
      ({ stores }) => stores.gcpAuthStore.update(gcpAuth)
    );
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async get({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TGcpAuthWithOrg> {
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.Read
    });
    const gcpAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.gcpAuthStore.findByIdentityId(identityId)
      : null;
    if (!gcpAuth) throw new RuleViolationError({ message: "The identity does not have GCP Auth attached" });
    return { ...gcpAuth.toJSON(), orgId: managed.orgId };
  }

  async revoke({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TGcpAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.RevokeAuth,
      baseMessage: "Failed to revoke gcp auth of identity with more privileged role"
    });
    if (!managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "The identity does not have gcp auth" });
    }

    const deleted = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Removed),
      async ({ stores }) => {
        const row = await stores.gcpAuthStore.deleteByIdentityId(identityId);
        if (!row) throw new RuleViolationError({ message: "The identity does not have gcp auth" });
        return row;
      }
    );
    return { ...deleted.toJSON(), orgId: managed.orgId };
  }
}
