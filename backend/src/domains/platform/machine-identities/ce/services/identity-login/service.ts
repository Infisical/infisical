import { IdentityAuthMethod } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { AuthenticationRefusedError, EntityNotFoundError } from "@app/domains/lib/errors";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { logger } from "@app/lib/logger";
import {
  AuthAttemptAuthMethod,
  AuthAttemptAuthResult,
  authAttemptCounter,
  recordAuthAttemptMetric
} from "@app/lib/telemetry/metrics";

import { AccessTokenPolicy } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import {
  TAccessTokenService,
  TIdentityLoginService,
  TIdentityStore,
  TIssuedAccessToken,
  TLastLoginDebounceCache,
  TLoginOrg,
  TTokenScope,
  TVerifiedLogin
} from "../dependencies";

const AUTH_ATTEMPT_METHOD: Record<IdentityAuthMethod, AuthAttemptAuthMethod> = {
  [IdentityAuthMethod.TOKEN_AUTH]: AuthAttemptAuthMethod.TOKEN_AUTH,
  [IdentityAuthMethod.UNIVERSAL_AUTH]: AuthAttemptAuthMethod.UNIVERSAL_AUTH,
  [IdentityAuthMethod.KUBERNETES_AUTH]: AuthAttemptAuthMethod.KUBERNETES_AUTH,
  [IdentityAuthMethod.GCP_AUTH]: AuthAttemptAuthMethod.GCP_AUTH,
  [IdentityAuthMethod.ALICLOUD_AUTH]: AuthAttemptAuthMethod.ALICLOUD_AUTH,
  [IdentityAuthMethod.AWS_AUTH]: AuthAttemptAuthMethod.AWS_AUTH,
  [IdentityAuthMethod.AZURE_AUTH]: AuthAttemptAuthMethod.AZURE_AUTH,
  [IdentityAuthMethod.TLS_CERT_AUTH]: AuthAttemptAuthMethod.TLS_CERT_AUTH,
  [IdentityAuthMethod.OCI_AUTH]: AuthAttemptAuthMethod.OCI_AUTH,
  [IdentityAuthMethod.OIDC_AUTH]: AuthAttemptAuthMethod.OIDC_AUTH,
  [IdentityAuthMethod.JWT_AUTH]: AuthAttemptAuthMethod.JWT_AUTH,
  [IdentityAuthMethod.LDAP_AUTH]: AuthAttemptAuthMethod.LDAP_AUTH,
  [IdentityAuthMethod.SPIFFE_AUTH]: AuthAttemptAuthMethod.SPIFFE_AUTH
};

export type TIdentityLoginServiceDeps = {
  identityStore: Pick<TIdentityStore, "findById">;
  organizationsService: Pick<TOrganizationsService, "findAnyOrganization" | "findSubOrganizationInRootBySlug">;
  membershipService: Pick<TMembershipService, "findEffectiveOrgMembership" | "recordIdentityLogin">;
  lastLoginDebounceCache: TLastLoginDebounceCache;
  accessTokenService: Pick<TAccessTokenService, "issue">;
  config: { isTelemetryEnabled: boolean };
};

type TLoginInput = Parameters<TIdentityLoginService["login"]>[0];

// The part every auth method's login shares; a method only proves who the caller is (verify).
export class IdentityLoginService implements TIdentityLoginService {
  constructor(private readonly deps: TIdentityLoginServiceDeps) {}

  async login({
    identityId,
    authMethod,
    organizationSlug,
    subOrganizationNoun,
    policy,
    client,
    verify
  }: TLoginInput): Promise<TIssuedAccessToken & { identity: Identity }> {
    const startTime = performance.now();
    const identity = await this.deps.identityStore.findById(identityId);
    const org = identity ? await this.findOrg(identity.orgId) : null;
    if (!identity || !org) throw new AuthenticationRefusedError({ message: "Identity not found" });

    const recordAttempt = (result: AuthAttemptAuthResult, error?: unknown) => {
      if (this.deps.config.isTelemetryEnabled) {
        authAttemptCounter.add(1, {
          "infisical.identity.id": identity.id,
          "infisical.identity.name": identity.name,
          "infisical.organization.id": org.id,
          "infisical.organization.name": org.name,
          "infisical.identity.auth_method": AUTH_ATTEMPT_METHOD[authMethod],
          "infisical.identity.auth_result": result,
          "client.address": client.ipAddress,
          "user_agent.original": client.userAgent
        });
      }
      recordAuthAttemptMetric({ startTime, method: AUTH_ATTEMPT_METHOD[authMethod], result, orgId: org.id, error });
    };

    try {
      const verified = await verify({ identity, org });
      const scope = await this.resolveLoginScope({ identity, org, organizationSlug, subOrganizationNoun });
      // After the credentials are verified, so only a caller holding them learns the identity is disabled, and before a
      // use or a last login is recorded for a login that is refused.
      identity.assertNotDisabled();
      if (verified.onAuthorized) await verified.onAuthorized();
      await this.recordLogin({ identity, authMethod });
      const issued = await this.issue({ identity, authMethod, scope, policy, verified });
      recordAttempt(AuthAttemptAuthResult.SUCCESS);
      return { ...issued, identity };
    } catch (error) {
      recordAttempt(AuthAttemptAuthResult.FAILURE, error);
      throw error;
    }
  }

  async resolveScope({
    identity,
    organizationSlug
  }: {
    identity: Identity;
    organizationSlug?: string;
  }): Promise<TTokenScope> {
    const org = await this.findOrg(identity.orgId);
    if (!org) throw new EntityNotFoundError({ message: `Organization with ID '${identity.orgId}' not found` });
    return this.resolveLoginScope({ identity, org, organizationSlug });
  }

  // Never throws: it runs after a login's credential writes (a client secret's use, a Token Auth token) have
  // committed, so failing here would refuse a login whose side effects already happened.
  async recordLogin({ identity, authMethod }: { identity: Identity; authMethod: IdentityAuthMethod }): Promise<void> {
    try {
      if (!(await this.deps.lastLoginDebounceCache.claim(identity.id))) return;
      await this.deps.membershipService.recordIdentityLogin({
        identityId: identity.id,
        orgId: identity.orgId,
        projectId: identity.projectId,
        authMethod
      });
    } catch (error) {
      logger.warn(error, `Failed to record identity last login [identityId=${identity.id}] [authMethod=${authMethod}]`);
    }
  }

  private async findOrg(orgId: string): Promise<TLoginOrg | null> {
    const org = await this.deps.organizationsService.findAnyOrganization(orgId);
    if (!org) return null;
    const { id, name, slug, rootOrgId, parentOrgId } = org.toJSON();
    return { id, name, slug, rootOrgId, parentOrgId };
  }

  // A sub-org identity is always scoped to its own org; a root org identity may name one of its root's sub-orgs.
  private async resolveLoginScope({
    identity,
    org,
    organizationSlug,
    subOrganizationNoun = "slug"
  }: {
    identity: Identity;
    org: TLoginOrg;
    organizationSlug?: string;
    subOrganizationNoun?: "name" | "slug";
  }): Promise<TTokenScope> {
    const isSubOrgIdentity = Boolean(org.rootOrgId);
    let scope: Pick<TLoginOrg, "id" | "rootOrgId" | "parentOrgId"> = org;
    if (organizationSlug && org.slug !== organizationSlug && !isSubOrgIdentity) {
      const subOrg = await this.deps.organizationsService.findSubOrganizationInRootBySlug({
        rootOrgId: org.id,
        slug: organizationSlug
      });
      if (!subOrg) {
        throw new EntityNotFoundError({
          message: `Sub organization with ${subOrganizationNoun} ${organizationSlug} not found`
        });
      }
      const membership = await this.deps.membershipService.findEffectiveOrgMembership({
        actor: Actor.identity(identity.id),
        orgId: subOrg.id
      });
      if (!membership) {
        throw new AuthenticationRefusedError({
          message: `Identity not authorized to access sub organization ${organizationSlug}`,
          details: {
            reasonCode: "sub_org_unauthorized",
            identityId: identity.id,
            orgId: identity.orgId,
            identityName: identity.name
          }
        });
      }
      scope = subOrg;
    }

    const rootOrgId = scope.rootOrgId ?? scope.id;
    return {
      orgId: scope.id,
      rootOrgId,
      parentOrgId: scope.parentOrgId ?? rootOrgId,
      subOrganizationId: isSubOrgIdentity || scope.id !== org.id ? scope.id : null
    };
  }

  private async issue({
    identity,
    authMethod,
    scope,
    policy,
    verified
  }: {
    identity: Identity;
    authMethod: IdentityAuthMethod;
    scope: TTokenScope;
    policy: AccessTokenPolicy;
    verified: TVerifiedLogin;
  }): Promise<TIssuedAccessToken> {
    const { identityAuth, cnf, clientSecretId } = verified;
    return this.deps.accessTokenService.issue({
      identityId: identity.id,
      identityName: identity.name,
      authMethod,
      ...scope,
      policy,
      identityAuth,
      cnf,
      clientSecretId
    });
  }
}
