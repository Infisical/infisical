import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";

import { MissingTtlFallback, TrustedIpsSubject } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { OciAuth, TOciCallerRefusal } from "../../models/oci-auth";
import { getOciSignerUserOcid, isOciIdentityHost } from "../../models/oci-signed-request";
import { TAuthMethodAdminService, TIdentityLoginService, TLoginClient } from "../dependencies";
import { authMethodChange } from "../helpers/auth-method-change";
import {
  TOciAuthService,
  TOciAuthSettingsInput,
  TOciAuthStore,
  TOciAuthWithOrg,
  TOciIdentityClient,
  TOciSignedHeaders
} from "./dependencies";

export type TOciAuthServiceDeps = {
  ociAuthStore: Pick<TOciAuthStore, "findByIdentityId">;
  ociIdentityClient: TOciIdentityClient;
  identityLoginService: Pick<TIdentityLoginService, "login">;
  authMethodAdminService: TAuthMethodAdminService;
};

const AUTH_METHOD = IdentityAuthMethod.OCI_AUTH;
const changeOf = authMethodChange(AUTH_METHOD);

const refused = (refusal: TOciCallerRefusal, identity: Identity) =>
  new AuthenticationRefusedError({
    message: refusal.message,
    details: {
      reasonCode: refusal.reasonCode,
      identityId: identity.id,
      orgId: identity.orgId,
      identityName: identity.name
    }
  });

// OCI Auth: a caller proves an OCI user by signing a GetUser request with its user API key, which we replay.
export class OciAuthService implements TOciAuthService {
  constructor(private readonly deps: TOciAuthServiceDeps) {}

  async login({
    identityId,
    userOcid,
    headers,
    organizationSlug,
    client
  }: {
    identityId: string;
    userOcid: string;
    headers: TOciSignedHeaders;
    organizationSlug?: string;
    client: TLoginClient;
  }) {
    const ociAuth = await this.deps.ociAuthStore.findByIdentityId(identityId);
    if (!ociAuth) {
      throw new EntityNotFoundError({ message: "OCI auth method not found for identity, did you configure OCI auth?" });
    }

    const issued = await this.deps.identityLoginService.login({
      identityId,
      authMethod: AUTH_METHOD,
      organizationSlug,
      policy: ociAuth.policy,
      client,
      verify: async ({ identity }) => {
        if (!isOciIdentityHost(headers.host)) {
          throw new RuleViolationError({
            message: "Invalid OCI host format. Expected format: identity.<region>.oraclecloud.com"
          });
        }

        const signerUserOcid = getOciSignerUserOcid(headers.authorization);
        if (!signerUserOcid) {
          throw new RuleViolationError({
            message:
              "Invalid OCI signature: the authorization header must be signed by an OCI user API key (keyId in the form <tenancy-ocid>/<user-ocid>/<fingerprint>)."
          });
        }

        // Checked before the call so a request signed by one user cannot be presented as another.
        if (signerUserOcid !== userOcid) {
          throw refused(
            {
              reasonCode: "signer_mismatch",
              message: "Access denied: the OCI user that signed the request does not match the provided user OCID."
            },
            identity
          );
        }

        const caller = await this.deps.ociIdentityClient.getUser({ identityId: identity.id, userOcid, headers });
        const refusal = ociAuth.findCallerRefusal(caller);
        if (refusal) throw refused(refusal, identity);
        return {};
      }
    });
    return { ...issued, ociAuth: ociAuth.toJSON() };
  }

  async attach({
    actor,
    identityId,
    tenancyOcid,
    allowedUsernames,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: TOciAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TOciAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to add OCI auth to identity with more privileged role"
    });
    if (managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "Failed to add OCI Auth to already configured identity" });
    }

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit }
    });
    const ociAuth = OciAuth.create({ identityId, policy, tenancyOcid, allowedUsernames });

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Added),
      ({ stores }) => stores.ociAuthStore.insert(ociAuth)
    );
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async update({
    actor,
    identityId,
    tenancyOcid,
    allowedUsernames,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: Parameters<TOciAuthService["update"]>[0]): Promise<TOciAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to update OCI auth of identity with more privileged role"
    });
    const ociAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.ociAuthStore.findByIdentityId(identityId)
      : null;
    if (!ociAuth) throw new EntityNotFoundError({ message: "The identity does not have OCI Auth attached" });

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit },
      existing: { policy: ociAuth.policy, missingTtlFallback: MissingTtlFallback.ExistingTtl }
    });
    ociAuth.update({ tenancyOcid, allowedUsernames }, policy);

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Updated),
      ({ stores }) => stores.ociAuthStore.update(ociAuth)
    );
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async get({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TOciAuthWithOrg> {
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.Read
    });
    const ociAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.ociAuthStore.findByIdentityId(identityId)
      : null;
    if (!ociAuth) throw new RuleViolationError({ message: "The identity does not have OCI Auth attached" });
    return { ...ociAuth.toJSON(), orgId: managed.orgId };
  }

  async revoke({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TOciAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.RevokeAuth,
      baseMessage: "Failed to revoke OCI auth of identity with more privileged role"
    });
    if (!managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "The identity does not have OCI auth" });
    }

    const deleted = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Removed),
      async ({ stores }) => {
        const row = await stores.ociAuthStore.deleteByIdentityId(identityId);
        if (!row) throw new RuleViolationError({ message: "The identity does not have OCI auth" });
        return row;
      }
    );
    return { ...deleted.toJSON(), orgId: managed.orgId };
  }
}
