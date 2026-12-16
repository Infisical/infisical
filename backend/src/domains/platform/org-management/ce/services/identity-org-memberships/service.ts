import { AccessScope } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipRecord, TRoleInput } from "@app/domains/platform/access-control/ce/module";
import {
  TAccessTokenService,
  TAvailableIdentity,
  TIdentityMembershipDetails,
  TIdentityMembershipView,
  TIdentityService,
  TWithLockedAuthMethods
} from "@app/domains/platform/machine-identities/ce/module";
import {
  OrgPermissionIdentityActions,
  OrgPermissionSubjects,
  TOrgIdentityMembershipService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { TOrgManagementStores } from "../dependencies";
import { OrgIdentityListing } from "../identity-listings/listing";

export type TIdentityOrgMembershipService = {
  // A root org's identity into the actor's sub-org. Lifts the identity's org revocation markers with the add.
  createMembership(input: {
    actor: TActorContext;
    identityId: string;
    roles: TRoleInput[];
  }): Promise<TMembershipRecord>;
  // Deactivating writes an org revocation marker with the change, reactivating lifts it.
  updateMembership(input: {
    actor: TActorContext;
    identityId: string;
    roles: TRoleInput[];
    isActive?: boolean;
  }): Promise<TMembershipRecord>;
  listMemberships(input: {
    actor: TActorContext;
    limit?: number;
    offset?: number;
    identityName?: string;
    roles?: string[];
  }): Promise<{ docs: TWithLockedAuthMethods<TIdentityMembershipView>[]; totalCount: number }>;
  getMembership(input: {
    actor: TActorContext;
    identityId: string;
  }): Promise<TWithLockedAuthMethods<TIdentityMembershipDetails>>;
  // The root org's identities not yet in the actor's sub-org; none in a root org.
  listAvailableIdentities(input: { actor: TActorContext }): Promise<TAvailableIdentity[]>;
};

export class IdentityOrgMembershipService implements TIdentityOrgMembershipService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly orgIdentityMembershipService: TOrgIdentityMembershipService,
    private readonly identityService: Pick<
      TIdentityService,
      "findById" | "findIdentityMembership" | "listAvailableIdentities" | "withLockedAuthMethods"
    >,
    private readonly accessTokenService: Pick<TAccessTokenService, "within" | "bumpRevocationVersion">,
    private readonly transactionRunner: TTransactionRunner<TOrgManagementStores>,
    private readonly listing: Pick<OrgIdentityListing, "pageOrgMemberships">
  ) {}

  async createMembership({
    actor,
    identityId,
    roles
  }: {
    actor: TActorContext;
    identityId: string;
    roles: TRoleInput[];
  }): Promise<TMembershipRecord> {
    const addition = await this.orgIdentityMembershipService.authorizeIdentityAdd({
      actor,
      identityId,
      roles,
      assertIdentity: async () => {
        const identity = await this.requireIdentity(identityId);
        if (identity.orgId !== actor.org.rootOrgId) {
          throw new RuleViolationError({ message: "Only identities from parent organization can be invited" });
        }
        if (identity.isProjectManaged()) {
          throw new RuleViolationError({
            message: "Failed to create organization membership for a project scoped identity"
          });
        }
      }
    });

    const membership = await this.transactionRunner.run(async ({ tx }) => {
      const added = await this.orgIdentityMembershipService.within(tx).addMember(addition);
      // Re-adding an identity removed earlier lifts its org revocation with the insert.
      await this.accessTokenService.within(tx).removeOrgMembershipRevocations({ identityId, orgId: addition.orgId });
      return added;
    });
    // After commit, so a cached deny re-checks against the restored state.
    await this.accessTokenService.bumpRevocationVersion(identityId);
    return membership;
  }

  async updateMembership({
    actor,
    identityId,
    roles,
    isActive
  }: {
    actor: TActorContext;
    identityId: string;
    roles: TRoleInput[];
    isActive?: boolean;
  }): Promise<TMembershipRecord> {
    const change = await this.orgIdentityMembershipService.authorizeIdentityUpdate({
      actor,
      identityId,
      roles,
      isActive,
      findIdentityOrgId: async () => (await this.identityService.findById(identityId))?.orgId,
      assertIdentity: async () => {
        const identity = await this.requireIdentity(identityId);
        if (identity.isProjectManaged()) {
          throw new RuleViolationError({
            message: "Failed to create organization membership for a project scoped identity"
          });
        }
      }
    });

    const { membership, revocationChanged } = await this.transactionRunner.run(async ({ tx }) => {
      const { wasActive, membership: changed } = await this.orgIdentityMembershipService.within(tx).applyChange(change);
      // wasActive is read under the row lock, so concurrent toggles decide on committed state.
      const shouldRevoke = isActive === false && wasActive !== false;
      const shouldRestore = isActive === true && wasActive === false;
      const tokens = this.accessTokenService.within(tx);
      if (shouldRevoke) await tokens.insertOrgMembershipRevocation({ identityId, orgId: change.orgId });
      if (shouldRestore) await tokens.removeOrgMembershipRevocations({ identityId, orgId: change.orgId });
      return { membership: changed, revocationChanged: shouldRevoke || shouldRestore };
    });
    if (revocationChanged) await this.accessTokenService.bumpRevocationVersion(identityId);
    return membership;
  }

  async listMemberships({
    actor,
    limit,
    offset,
    identityName,
    roles
  }: {
    actor: TActorContext;
    limit?: number;
    offset?: number;
    identityName?: string;
    roles?: string[];
  }): Promise<{ docs: TWithLockedAuthMethods<TIdentityMembershipView>[]; totalCount: number }> {
    await this.assertCanReadIdentities(actor);
    const { docs, totalCount } = await this.listing.pageOrgMemberships({
      orgId: actor.org.id,
      limit,
      offset,
      name: identityName,
      roles
    });
    return { docs: await this.identityService.withLockedAuthMethods(docs), totalCount };
  }

  async getMembership({
    actor,
    identityId
  }: {
    actor: TActorContext;
    identityId: string;
  }): Promise<TWithLockedAuthMethods<TIdentityMembershipDetails>> {
    await this.assertCanReadIdentities(actor);
    const membership = await this.identityService.findIdentityMembership({
      scope: { scope: AccessScope.Organization, orgId: actor.org.id },
      identityId
    });
    if (!membership) throw new EntityNotFoundError({ message: "Identity membership not found" });
    const [withLockouts] = await this.identityService.withLockedAuthMethods([membership]);
    return withLockouts;
  }

  async listAvailableIdentities({ actor }: { actor: TActorContext }): Promise<TAvailableIdentity[]> {
    await this.assertCanReadIdentities(actor);
    if (actor.org.rootOrgId === actor.org.id) return [];
    return this.identityService.listAvailableIdentities({
      scope: { scope: AccessScope.Organization, orgId: actor.org.id },
      rootOrgId: actor.org.rootOrgId
    });
  }

  private async assertCanReadIdentities(actor: TActorContext) {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionIdentityActions.Read, subject: OrgPermissionSubjects.Identity });
  }

  private async requireIdentity(identityId: string) {
    const identity = await this.identityService.findById(identityId);
    if (!identity) throw new EntityNotFoundError({ message: `Machine identity with ID '${identityId}' not found` });
    return identity;
  }
}
