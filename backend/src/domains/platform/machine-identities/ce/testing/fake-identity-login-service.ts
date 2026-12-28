import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError, EntityNotFoundError } from "@app/domains/lib/errors";

import { Identity } from "../models/identity";
import {
  TIdentityLoginService,
  TIssuedAccessToken,
  TLoginOrg,
  TTokenScope,
  TVerifiedLogin
} from "../services/dependencies";
import { FakeAccessTokenService } from "./fake-access-token-service";
import { InMemoryIdentityStore } from "./in-memory-identity-store";

// Logs in identities in the store it is given whose org was seeded, running verify and onAuthorized like the real one,
// and issues through the fake access token service. organizationSlug must name a seeded sub-org of the identity's org.
export class FakeIdentityLoginService implements TIdentityLoginService {
  private readonly orgs = new Map<string, TLoginOrg>();

  // parentOrgId -> slug -> sub-org the identity may log in to.
  private readonly subOrgs = new Map<string, Map<string, TLoginOrg>>();

  readonly logins: { identityId: string; authMethod: IdentityAuthMethod; verified: TVerifiedLogin }[] = [];

  readonly recordedLogins: { identityId: string; authMethod: IdentityAuthMethod }[] = [];

  constructor(
    readonly identityStore: InMemoryIdentityStore = new InMemoryIdentityStore(),
    readonly accessTokenService: FakeAccessTokenService = new FakeAccessTokenService()
  ) {}

  seedOrg(org: TLoginOrg): this {
    this.orgs.set(org.id, org);
    return this;
  }

  seedSubOrg(parentOrgId: string, slug: string, subOrg: TLoginOrg): this {
    const bySlug = this.subOrgs.get(parentOrgId) ?? new Map<string, TLoginOrg>();
    bySlug.set(slug, subOrg);
    this.subOrgs.set(parentOrgId, bySlug);
    return this;
  }

  async login({
    identityId,
    authMethod,
    organizationSlug,
    policy,
    verify
  }: Parameters<TIdentityLoginService["login"]>[0]): Promise<TIssuedAccessToken & { identity: Identity }> {
    const identity = await this.identityStore.findById(identityId);
    const org = identity ? this.orgs.get(identity.orgId) : undefined;
    if (!identity || !org) throw new AuthenticationRefusedError({ message: "Identity not found" });

    const verified = await verify({ identity, org });
    const scope = this.resolveLoginScope(identity, org, organizationSlug);
    identity.assertNotDisabled();
    if (verified.onAuthorized) await verified.onAuthorized();
    await this.recordLogin({ identity, authMethod });

    this.logins.push({ identityId, authMethod, verified });
    const { identityAuth, cnf, clientSecretId } = verified;
    const issued = await this.accessTokenService.issue({
      identityId,
      identityName: identity.name,
      authMethod,
      ...scope,
      policy,
      identityAuth,
      cnf,
      clientSecretId
    });
    return { ...issued, identity };
  }

  async resolveScope({ identity, organizationSlug }: { identity: Identity; organizationSlug?: string }) {
    const org = this.orgs.get(identity.orgId);
    if (!org) throw new EntityNotFoundError({ message: `Organization with ID '${identity.orgId}' not found` });
    return this.resolveLoginScope(identity, org, organizationSlug);
  }

  async recordLogin({ identity, authMethod }: { identity: Identity; authMethod: IdentityAuthMethod }) {
    this.recordedLogins.push({ identityId: identity.id, authMethod });
  }

  private resolveLoginScope(identity: Identity, org: TLoginOrg, organizationSlug?: string): TTokenScope {
    let scope = org;
    if (organizationSlug && organizationSlug !== org.slug) {
      const subOrg = this.subOrgs.get(org.id)?.get(organizationSlug);
      if (!subOrg) {
        throw new AuthenticationRefusedError({
          message: `Identity not authorized to access sub organization ${organizationSlug}`,
          details: {
            reasonCode: "sub_org_unauthorized",
            identityId: identity.id,
            orgId: org.id,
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
      subOrganizationId: scope.id === org.id ? null : scope.id
    };
  }
}
