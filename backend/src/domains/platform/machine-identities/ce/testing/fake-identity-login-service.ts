import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";

import { AccessTokenPolicy } from "../models/access-token-policy";
import { Identity } from "../models/identity";
import { TIdentityLoginService, TIssuedAccessToken, TLoginOrg, TVerifiedLogin } from "../services/dependencies";
import { FakeAccessTokenService } from "./fake-access-token-service";
import { InMemoryIdentityStore } from "./in-memory-identity-store";

// Logs in identities in the store it is given whose org was seeded, running verify like the real one, and issues
// through the fake access token service. organizationSlug must name a seeded sub-org of the identity's org.
export class FakeIdentityLoginService implements TIdentityLoginService {
  private readonly orgs = new Map<string, TLoginOrg>();

  // parentOrgId -> slug -> sub-org the identity may log in to.
  private readonly subOrgs = new Map<string, Map<string, TLoginOrg>>();

  readonly logins: { identityId: string; authMethod: IdentityAuthMethod; verified: TVerifiedLogin }[] = [];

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
  }: {
    identityId: string;
    authMethod: IdentityAuthMethod;
    organizationSlug?: string;
    policy: AccessTokenPolicy;
    verify: (context: { identity: Identity; org: TLoginOrg }) => Promise<TVerifiedLogin>;
  }): Promise<TIssuedAccessToken & { identity: Identity }> {
    const identity = await this.identityStore.findById(identityId);
    const org = identity ? this.orgs.get(identity.orgId) : undefined;
    if (!identity || !org) {
      throw new AuthenticationRefusedError({
        message: "Identity not found",
        details: { reasonCode: "identity_not_found", identityId }
      });
    }

    const verified = await verify({ identity, org });

    let scope = org;
    if (organizationSlug) {
      const subOrg = this.subOrgs.get(org.id)?.get(organizationSlug);
      if (!subOrg) {
        throw new AuthenticationRefusedError({
          message: "Identity is not authorized to access this sub-organization",
          details: { reasonCode: "sub_org_unauthorized", identityId, orgId: org.id, identityName: identity.name }
        });
      }
      scope = subOrg;
    }

    this.logins.push({ identityId, authMethod, verified });
    const rootOrgId = scope.rootOrgId ?? scope.id;
    const issued = await this.accessTokenService.issue({
      identityId,
      identityName: identity.name,
      authMethod,
      orgId: scope.id,
      rootOrgId,
      parentOrgId: scope.parentOrgId ?? rootOrgId,
      subOrganizationId: scope.id === org.id ? null : scope.id,
      policy,
      ...verified
    });
    return { ...issued, identity };
  }
}
