import { AccessScope, MembershipsSchema } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import {
  TIdentityListingStore,
  TIdentityMembershipDetails,
  TIdentityMembershipScope,
  TIdentityMetadata,
  TIdentityWithAuthMethods,
  TIdentityWithMetadata,
  TOrgMemberIdentity,
  TPage
} from "../dependencies";

export type TIdentityDirectoryDeps = {
  listingStore: Pick<TIdentityListingStore, "findIdentityWithAuthMethods" | "findIdentityDetails" | "listIdentities">;
  membershipService: Pick<TMembershipService, "getMember" | "listAttributes">;
};

// An identity from this domain's tables joined in code with what Access Control holds for it (its memberships and
// metadata), so no read here touches Access Control's tables.
export class IdentityDirectory {
  constructor(private readonly deps: TIdentityDirectoryDeps) {}

  // An identity with an org membership in orgId that holds a role, whichever org or project owns it.
  async findOrgMemberIdentity(
    { identityId, orgId }: { identityId: string; orgId: string },
    options?: TReadOptions
  ): Promise<TOrgMemberIdentity | null> {
    const found = await this.deps.listingStore.findIdentityWithAuthMethods(identityId, options);
    if (!found) return null;
    const membership = await this.deps.membershipService.getMember(
      { scope: AccessScope.Organization, orgId },
      Actor.identity(identityId),
      options
    );
    return membership && membership.roles.length > 0 ? found : null;
  }

  async findIdentityDetails(
    input: { identityId: string; orgId: string; projectId: string | null },
    options?: TReadOptions
  ): Promise<(TIdentityWithAuthMethods & { metadata: TIdentityMetadata[] }) | null> {
    const identity = await this.deps.listingStore.findIdentityDetails(input, options);
    if (!identity) return null;
    const [withMetadata] = await this.withMetadata([identity], options);
    return withMetadata;
  }

  async listIdentities(
    input: TPage & { orgId: string; projectId: string | null; search?: string },
    options?: TReadOptions
  ): Promise<{ docs: TIdentityWithMetadata[]; count: number }> {
    const { docs, count } = await this.deps.listingStore.listIdentities(input, options);
    return { docs: await this.withMetadata(docs, options), count };
  }

  // The identity's own membership in the scope, if it holds a role there.
  async findIdentityMembership(
    { scope, identityId }: { scope: TIdentityMembershipScope; identityId: string },
    options?: TReadOptions
  ): Promise<TIdentityMembershipDetails | null> {
    const found = await this.deps.listingStore.findIdentityWithAuthMethods(identityId, options);
    if (!found) return null;
    const membership = await this.deps.membershipService.getMember(scope, Actor.identity(identityId), options);
    if (!membership || membership.roles.length === 0) return null;

    const [{ metadata }] = await this.withMetadata([found.identity], options);
    const { identity, authMethods } = found;
    return {
      ...MembershipsSchema.parse(membership.toJSON()),
      identity: {
        id: identity.id,
        name: identity.name,
        hasDeleteProtection: identity.hasDeleteProtection,
        isDisabled: identity.isDisabled,
        orgId: identity.orgId,
        projectId: identity.projectId,
        authMethods,
        metadata
      },
      roles: membership.roles.map((assignment) => {
        const role = assignment.toJSON();
        return {
          id: role.id,
          role: role.role,
          customRoleSlug: role.customRoleSlug ?? null,
          customRoleName: role.customRoleName ?? null,
          isTemporary: role.isTemporary,
          temporaryMode: role.temporaryMode ?? null,
          temporaryRange: role.temporaryRange ?? null,
          temporaryAccessStartTime: role.temporaryAccessStartTime ?? null,
          temporaryAccessEndTime: role.temporaryAccessEndTime ?? null,
          createdAt: role.createdAt,
          updatedAt: role.updatedAt
        };
      })
    };
  }

  // Not narrowed to an org: an identity's metadata is listed wherever it is read.
  private async withMetadata<T extends { id: string }>(
    identities: T[],
    options?: TReadOptions
  ): Promise<(T & { metadata: TIdentityMetadata[] })[]> {
    if (!identities.length) return [];
    const attributes = await this.deps.membershipService.listAttributes(
      { actorType: ActorType.IDENTITY, actorIds: identities.map((identity) => identity.id) },
      options
    );
    const byIdentity = new Map<string, TIdentityMetadata[]>();
    attributes.forEach(({ actorId, id, key, value }) => {
      const metadata = byIdentity.get(actorId);
      if (metadata) metadata.push({ id, key, value });
      else byIdentity.set(actorId, [{ id, key, value }]);
    });
    return identities.map((identity) => ({ ...identity, metadata: byIdentity.get(identity.id) ?? [] }));
  }
}
