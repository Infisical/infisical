import { AccessScope, IdentityAuthMethod, OrgMembershipRole } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  Meter,
  Plan,
  PlanFeature,
  PlanLimit,
  SeatUsage,
  TLicenseService,
  TUsageMeteringService
} from "@app/domains/platform/license/ce/module";
import {
  isSeatCountedProjectType,
  OrgPermissionIdentityActions,
  OrgPermissionSubjects,
  TOrganizationsService,
  TOrgIdentityMembershipService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { Identity, TIdentityRecord } from "../../models/identity";
import { TokenAuth } from "../../models/token-auth";
import {
  TAccessTokenService,
  TAvailableIdentity,
  TIdentityDetails,
  TIdentityListingFact,
  TIdentityListingStore,
  TIdentityMembershipDetails,
  TIdentityMembershipScope,
  TIdentityMetadataInput,
  TIdentityNameSearch,
  TIdentityRootOrg,
  TIdentityService,
  TIdentityStore,
  TIdentityTransaction,
  TIdentityWithMetadata,
  TLockoutCache,
  TMachineIdentitiesStores,
  TPage,
  TWithLockedAuthMethods
} from "../dependencies";
import { IdentityDirectory } from "../helpers/identity-directory";
import { IdentityLifecycle } from "../helpers/identity-lifecycle";
import {
  assertIdentitySeatAvailable,
  assertNotDisablingSelf,
  CUSTOM_ROLE_NEEDS_RBAC,
  DISABLE_MORE_PRIVILEGED,
  IDENTITY_LIMIT_REACHED,
  V2_DELETE_PROTECTED
} from "../helpers/identity-plan-rules";

export type TIdentityServiceDeps = {
  transactionRunner: TTransactionRunner<TMachineIdentitiesStores>;
  identityStore: Pick<TIdentityStore, "findById" | "findByIds" | "searchByName">;
  listingStore: Pick<TIdentityListingStore, "listOrgLevelIdentitiesByIds" | "listIdentityFacts" | "listAuthMethods">;
  identityDirectory: Pick<IdentityDirectory, "findIdentityDetails" | "listIdentities" | "findIdentityMembership">;
  lockoutCache: Pick<TLockoutCache, "listLockedAuthMethods">;
  lifecycle: IdentityLifecycle;
  membershipService: Pick<
    TMembershipService,
    | "findEffectiveOrgMembership"
    | "getMemberById"
    | "getMember"
    | "listOrgMembershipsReaching"
    | "listIdentitiesWithActiveOrgAccess"
    | "listDirectIdentityIds"
  >;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission" | "getOrgPermissionByRoles">;
  licenseService: Pick<TLicenseService, "getPlan" | "getSeatCountScope" | "getSeatUsage">;
  usageMeteringService: Pick<TUsageMeteringService, "syncSeats" | "emit">;
  organizationsService: Pick<TOrganizationsService, "within" | "findRootOrganization">;
  orgIdentityMembershipService: Pick<TOrgIdentityMembershipService, "assertCanManageIdentity">;
  accessTokenService: Pick<TAccessTokenService, "within">;
};

export class IdentityService implements TIdentityService {
  constructor(private readonly deps: TIdentityServiceDeps) {}

  async findById(identityId: string, options?: TReadOptions): Promise<Identity | null> {
    return this.deps.identityStore.findById(identityId, options);
  }

  async findByIds(identityIds: string[], options?: TReadOptions): Promise<Identity[]> {
    return this.deps.identityStore.findByIds(identityIds, options);
  }

  // The instance admin's search over every org's identities.
  async searchByName(input: TIdentityNameSearch): Promise<{ identities: Identity[]; total: number }> {
    return this.deps.identityStore.searchByName(input);
  }

  // Joins the caller's transaction. createIdentity writes only the identity row: the caller writes its memberships.
  within(tx: TTransaction): TIdentityTransaction {
    const runner = this.deps.transactionRunner.within(tx);
    return {
      findById: async (identityId) => runner.run(async ({ stores }) => stores.identityStore.findById(identityId)),
      createIdentity: async (input) =>
        runner.run(async ({ stores }) => {
          const identity = Identity.create(input);
          await stores.identityStore.insert(identity);
          return identity;
        }),
      renameIdentity: async ({ identityId, name }) =>
        runner.run(async ({ stores }) => {
          const identity = await stores.identityStore.findById(identityId);
          if (!identity) throw new EntityNotFoundError({ message: `Identity with ID '${identityId}' not found` });
          identity.rename(name);
          await stores.identityStore.update(identity);
          return identity;
        }),
      createProjectIdentity: async ({ orgId, projectId, projectType, name, roles, customRoleIds, plan }) => {
        const identity = Identity.create({ name, orgId, projectId });
        await this.deps.lifecycle.create(
          {
            identity,
            orgRoles: IdentityLifecycle.noAccessOrgRole(),
            project: { projectId, roles, customRoleIds },
            beforeCreate: isSeatCountedProjectType(projectType)
              ? this.assertSeatAvailableUnderLock(orgId, plan)
              : undefined
          },
          tx
        );
        return identity;
      },
      attachTokenAuth: async ({ identity, policy, tokenName, orgId, rootOrgId, parentOrgId }) =>
        runner.run(async ({ stores }) => {
          await stores.tokenAuthStore.insert(TokenAuth.create({ identityId: identity.id, policy }));
          return this.deps.accessTokenService.within(tx).issuePersisted({
            identityId: identity.id,
            identityName: identity.name,
            authMethod: IdentityAuthMethod.TOKEN_AUTH,
            orgId,
            rootOrgId,
            parentOrgId,
            subOrganizationId: orgId,
            policy,
            name: tokenName
          });
        })
    };
  }

  async createOrgIdentityMembership({
    actor,
    orgId,
    name,
    role,
    hasDeleteProtection,
    isDisabled,
    metadata
  }: {
    actor: TActorContext;
    orgId: string;
    name: string;
    role: string;
    hasDeleteProtection: boolean;
    isDisabled?: boolean;
    metadata?: TIdentityMetadataInput;
  }): Promise<TIdentityDetails> {
    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor,
      orgId
    });
    permission.assert({
      action: OrgPermissionIdentityActions.Create,
      subject: OrgPermissionSubjects.Identity
    });

    const [rolePermission] = await this.deps.orgPermissionService.getOrgPermissionByRoles({
      orgId,
      roles: [role]
    });
    const customRole = rolePermission?.role;
    // Before the transaction: a plan cache miss calls the License Server.
    const plan = await this.deps.licenseService.getPlan(orgId);
    if (customRole && !plan.has(PlanFeature.Rbac)) throw new RuleViolationError({ message: CUSTOM_ROLE_NEEDS_RBAC });
    if (role !== OrgMembershipRole.NoAccess) {
      permission.assertBounds({
        actions: OrgPermissionIdentityActions.GrantPrivileges,
        subject: OrgPermissionSubjects.Identity,
        targets: [{ permission: rolePermission.permission }],
        message: "Failed to create identity"
      });
    }

    const identity = Identity.create({ name, orgId, hasDeleteProtection, isDisabled });
    const written = await this.deps.lifecycle.create({
      identity,
      orgRoles: {
        roles: [{ role, isTemporary: false }],
        customRoleIds: customRole ? new Map([[role, customRole.id]]) : new Map()
      },
      metadata,
      beforeCreate: this.assertSeatAvailableUnderLock(orgId, plan)
    });
    await this.deps.usageMeteringService.syncSeats(orgId);
    this.deps.usageMeteringService.emit(orgId, Meter.Identities);
    return { ...identity.toJSON(), authMethods: [], metadata: written };
  }

  async updateOrgIdentityMembership({
    actor,
    identityId,
    name,
    role,
    hasDeleteProtection,
    metadata
  }: {
    actor: TActorContext;
    identityId: string;
    name?: string;
    role?: string;
    hasDeleteProtection?: boolean;
    metadata?: TIdentityMetadataInput;
  }): Promise<TIdentityWithMetadata> {
    const { membership, permission } = await this.requireOrgMembership(
      actor,
      identityId,
      OrgPermissionIdentityActions.Edit
    );

    let customRoleId: string | undefined;
    if (role) {
      const [rolePermission] = await this.deps.orgPermissionService.getOrgPermissionByRoles({
        orgId: actor.org.id,
        roles: [role]
      });
      if (rolePermission?.role) {
        const plan = await this.deps.licenseService.getPlan(actor.org.id);
        if (!plan.has(PlanFeature.Rbac)) throw new RuleViolationError({ message: CUSTOM_ROLE_NEEDS_RBAC });
      }
      const current = await this.deps.membershipService.getMemberById(membership.id);
      const held = await this.deps.orgPermissionService.getOrgPermissionByRoles({
        orgId: actor.org.id,
        roles: current ? current.boundedRoleSlugs() : [],
        ignoreUnresolvedRoles: true
      });
      permission.assertOutranks({
        actions: OrgPermissionIdentityActions.GrantPrivileges,
        subject: OrgPermissionSubjects.Identity,
        held,
        message: "Failed to change the roles of a more privileged identity"
      });
      permission.assertBounds({
        actions: OrgPermissionIdentityActions.GrantPrivileges,
        subject: OrgPermissionSubjects.Identity,
        targets: [{ permission: rolePermission?.permission }],
        message: "Failed to update identity"
      });
      customRoleId = rolePermission?.role?.id;
    }

    await this.deps.lifecycle.assertMayModify(actor, identityId);
    const identity = await this.requireIdentity(identityId, { readFrom: ReadFrom.Primary });
    // Only a role change touches a linked identity's membership in the actor's sub-org.
    if (role)
      await this.deps.orgIdentityMembershipService.assertCanManageIdentity({ actor, identityOrgId: identity.orgId });
    identity.assertNotProjectManaged();
    if (name) identity.assertCanBeRenamedTo(name);

    // A parent org's identity is renamed and protected only from its own org; here it only gets a role. The truthiness
    // check is the v1 API's: `hasDeleteProtection: false` alone changes nothing.
    const owned = identity.isOwnedBy(actor.org.id);
    const changed = owned && Boolean(name || hasDeleteProtection);
    if (changed) identity.applyEdits({ name, hasDeleteProtection });

    const saved = await this.deps.lifecycle.update({
      identity,
      changed,
      metadata: owned ? metadata : undefined,
      alsoWrite: role
        ? async (memberships) => {
            await memberships.changeMembership({
              membershipId: membership.id,
              roles: {
                roles: [{ role, isTemporary: false }],
                customRoleIds: customRoleId ? new Map([[role, customRoleId]]) : new Map()
              }
            });
          }
        : undefined
    });
    return {
      ...saved.identity.toJSON(),
      metadata: saved.metadata,
      orgId: actor.org.id
    };
  }

  async setOrgIdentityDisabled({
    actor,
    identityId,
    isDisabled
  }: {
    actor: TActorContext;
    identityId: string;
    isDisabled: boolean;
  }): Promise<TIdentityRecord> {
    const { membership, permission } = await this.requireOrgMembership(
      actor,
      identityId,
      OrgPermissionIdentityActions.Edit
    );
    await this.deps.lifecycle.assertMayModify(actor, identityId);
    assertNotDisablingSelf(actor, identityId, isDisabled);
    const identity = await this.requireIdentity(identityId, { readFrom: ReadFrom.Primary });
    identity.assertNotProjectManaged();
    // An identity a sub-org reaches from its parent org is disabled only from the org that owns it.
    if (!identity.isOwnedBy(actor.org.id)) {
      throw new RuleViolationError({
        message: `Machine identity '${identity.name}' belongs to another organization. Only the organization that owns it can disable or enable it.`
      });
    }

    const current = await this.deps.membershipService.getMemberById(membership.id);
    const held = await this.deps.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: current ? current.boundedRoleSlugs() : [],
      ignoreUnresolvedRoles: true
    });
    permission.assertOutranks({
      actions: OrgPermissionIdentityActions.Edit,
      subject: OrgPermissionSubjects.Identity,
      held,
      message: DISABLE_MORE_PRIVILEGED
    });

    const saved = await this.deps.lifecycle.setDisabled({ identity, isDisabled });
    return saved.toJSON();
  }

  async deleteOwnedOrgIdentity({
    actor,
    identityId
  }: {
    actor: TActorContext;
    identityId: string;
  }): Promise<TIdentityRecord> {
    const current = await this.deps.membershipService.getMember(
      { scope: AccessScope.Organization, orgId: actor.org.id },
      Actor.identity(identityId)
    );
    if (!current)
      throw new EntityNotFoundError({
        message: `Failed to find identity with id ${identityId}`
      });

    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor,
      orgId: actor.org.id
    });
    permission.assert({
      action: OrgPermissionIdentityActions.Delete,
      subject: OrgPermissionSubjects.Identity
    });
    const held = await this.deps.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: current.boundedRoleSlugs(),
      ignoreUnresolvedRoles: true
    });
    permission.assertOutranks({
      actions: OrgPermissionIdentityActions.Delete,
      subject: OrgPermissionSubjects.Identity,
      held,
      message: "Failed to remove a more privileged identity from the organization"
    });
    await this.deps.lifecycle.assertMayModify(actor, identityId);

    const identity = await this.requireIdentity(identityId);
    identity.assertNotProjectManaged();
    if (!identity.isOwnedBy(actor.org.id)) {
      throw new RuleViolationError({
        message: "Identity is not owned by this organization"
      });
    }
    identity.assertDeletable();
    await this.deps.lifecycle.delete({ identity, meterOrgId: actor.org.id });
    return { ...identity.toJSON(), orgId: actor.org.id };
  }

  // The root org where the identity has an org membership of its own that holds a role.
  async getIdentityRootOrg(identityId: string): Promise<TIdentityRootOrg | undefined> {
    const memberships = (
      await this.deps.membershipService.listOrgMembershipsReaching(Actor.identity(identityId))
    ).filter((membership) => !membership.viaGroupId && membership.roles.length > 0);
    const orgs = await Promise.all(
      memberships.map(async (membership) => {
        const org = await this.deps.organizationsService.findRootOrganization(membership.orgId);
        return org && { id: org.id, name: org.name, slug: org.slug, role: membership.roles[0] };
      })
    );
    return orgs.find((org) => org !== null);
  }

  async createOrgIdentity({
    actor,
    name,
    hasDeleteProtection,
    isDisabled,
    metadata
  }: {
    actor: TActorContext;
    name: string;
    hasDeleteProtection: boolean;
    isDisabled?: boolean;
    metadata?: TIdentityMetadataInput;
  }): Promise<TIdentityDetails> {
    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor
    });
    permission.assert({
      action: OrgPermissionIdentityActions.Create,
      subject: OrgPermissionSubjects.Identity
    });

    const orgId = actor.org.id;
    await assertIdentitySeatAvailable(this.deps.licenseService, orgId);

    const identity = Identity.create({ name, orgId, hasDeleteProtection, isDisabled });
    const written = await this.deps.lifecycle.create({
      identity,
      orgRoles: IdentityLifecycle.noAccessOrgRole(),
      metadata
    });
    await this.deps.lifecycle.afterCreate({ orgId, inProject: false });
    return { ...identity.toJSON(), authMethods: [], metadata: written };
  }

  async updateOrgIdentity({
    actor,
    identityId,
    name,
    hasDeleteProtection,
    metadata
  }: {
    actor: TActorContext;
    identityId: string;
    name?: string;
    hasDeleteProtection?: boolean;
    metadata?: TIdentityMetadataInput;
  }): Promise<TIdentityWithMetadata> {
    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor
    });
    permission.assert({
      action: OrgPermissionIdentityActions.Edit,
      subject: OrgPermissionSubjects.Identity
    });

    const identity = await this.requireOrgOwnedIdentity(actor, identityId, { readFrom: ReadFrom.Primary });
    const saved = await this.deps.lifecycle.edit({ actor, identity, name, hasDeleteProtection, metadata });
    return { ...saved.identity.toJSON(), metadata: saved.metadata };
  }

  async deleteOrgIdentity({
    actor,
    identityId
  }: {
    actor: TActorContext;
    identityId: string;
  }): Promise<TIdentityRecord> {
    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor
    });
    permission.assert({
      action: OrgPermissionIdentityActions.Delete,
      subject: OrgPermissionSubjects.Identity
    });
    const current = await this.deps.membershipService.getMember(
      { scope: AccessScope.Organization, orgId: actor.org.id },
      Actor.identity(identityId)
    );
    const held = await this.deps.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: current ? current.boundedRoleSlugs() : [],
      ignoreUnresolvedRoles: true
    });
    permission.assertOutranks({
      actions: OrgPermissionIdentityActions.Delete,
      subject: OrgPermissionSubjects.Identity,
      held,
      message: "Failed to remove a more privileged identity from the organization"
    });

    const identity = await this.requireOrgOwnedIdentity(actor, identityId);
    await this.deps.lifecycle.assertMayModify(actor, identityId);
    identity.assertDeletable(V2_DELETE_PROTECTED);
    await this.deps.lifecycle.delete({ identity, meterOrgId: actor.org.id });
    return identity.toJSON();
  }

  async getOrgIdentity({
    actor,
    identityId
  }: {
    actor: TActorContext;
    identityId: string;
  }): Promise<TIdentityDetails & { activeLockoutAuthMethods: string[] }> {
    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor
    });
    permission.assert({
      action: OrgPermissionIdentityActions.Read,
      subject: OrgPermissionSubjects.Identity
    });

    const identity = await this.deps.identityDirectory.findIdentityDetails({
      identityId,
      orgId: actor.org.id,
      projectId: null
    });
    if (!identity)
      throw new EntityNotFoundError({
        message: `Identity with id ${identityId} not found`
      });
    const activeLockoutAuthMethods = await this.deps.lockoutCache.listLockedAuthMethods(identity.id);
    return { ...identity, activeLockoutAuthMethods };
  }

  async listOrgIdentities({
    actor,
    limit,
    offset,
    search
  }: TPage & { actor: TActorContext; search?: string }): Promise<{
    docs: TIdentityWithMetadata[];
    count: number;
  }> {
    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor
    });
    permission.assert({
      action: OrgPermissionIdentityActions.Read,
      subject: OrgPermissionSubjects.Identity
    });
    return this.deps.identityDirectory.listIdentities({
      orgId: actor.org.id,
      projectId: null,
      search,
      offset,
      limit
    });
  }

  async withLockedAuthMethods<T extends { identity: { id: string } }>(rows: T[]): Promise<TWithLockedAuthMethods<T>[]> {
    return Promise.all(
      rows.map(async (row) => ({
        ...row,
        identity: {
          ...row.identity,
          activeLockoutAuthMethods: await this.deps.lockoutCache.listLockedAuthMethods(row.identity.id)
        }
      }))
    );
  }

  // The identity's membership in the actor's org, after the actor's org permission allows action on identities.
  // Counted under the seat lock in the create's transaction, so concurrent creates can't pass the limit together.
  private assertSeatAvailableUnderLock(orgId: string, plan: Plan) {
    return async (tx: TTransaction) => {
      if (!plan.isLimited(PlanLimit.Identities)) return;
      const seatCountScope = this.deps.licenseService.getSeatCountScope(orgId);
      const counts = await this.deps.organizationsService.within(tx).lockAndCountBillableOrgActors(seatCountScope);
      if (!counts) throw new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });
      if (plan.exceeds(PlanLimit.Identities, SeatUsage.fromBillableActors(counts).identitiesUsed))
        throw new RuleViolationError({ message: IDENTITY_LIMIT_REACHED });
    };
  }

  private async requireOrgMembership(actor: TActorContext, identityId: string, action: OrgPermissionIdentityActions) {
    const membership = await this.deps.membershipService.findEffectiveOrgMembership({
      actor: Actor.identity(identityId),
      orgId: actor.org.id
    });
    if (!membership)
      throw new EntityNotFoundError({
        message: `Failed to find identity with id ${identityId}`
      });

    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor,
      orgId: actor.org.id
    });
    permission.assert({ action, subject: OrgPermissionSubjects.Identity });
    return { membership, permission };
  }

  private async requireIdentity(identityId: string, options?: TReadOptions): Promise<Identity> {
    const identity = await this.deps.identityStore.findById(identityId, options);
    if (!identity)
      throw new EntityNotFoundError({
        message: `Failed to find identity with id ${identityId}`
      });
    return identity;
  }

  // The v2 org routes reach only identities the actor's org owns, never a project's.
  private async requireOrgOwnedIdentity(
    actor: TActorContext,
    identityId: string,
    options?: TReadOptions
  ): Promise<Identity> {
    const identity = await this.deps.identityStore.findById(identityId, options);
    if (!identity || !identity.isOwnedBy(actor.org.id) || identity.isProjectManaged()) {
      throw new EntityNotFoundError({
        message: `Identity with id ${identityId} not found`
      });
    }
    return identity;
  }

  async findIdentityMembership(input: {
    scope: TIdentityMembershipScope;
    identityId: string;
  }): Promise<TIdentityMembershipDetails | null> {
    return this.deps.identityDirectory.findIdentityMembership(input);
  }

  // Org scope: the root org's identities not yet in the sub-org. Project scope: identities with active access to the
  // project's org (their own active row, or none and an active group) not yet in the project. Project-owned identities
  // are never offered.
  async listAvailableIdentities({
    scope,
    rootOrgId
  }: {
    scope: TIdentityMembershipScope;
    rootOrgId: string;
  }): Promise<TAvailableIdentity[]> {
    const [candidates, alreadyIn] = await Promise.all([
      scope.scope === AccessScope.Project
        ? this.deps.membershipService.listIdentitiesWithActiveOrgAccess(scope.orgId)
        : this.deps.membershipService.listDirectIdentityIds({ scope: AccessScope.Organization, orgId: rootOrgId }),
      this.deps.membershipService.listDirectIdentityIds(scope)
    ]);
    return this.deps.listingStore.listOrgLevelIdentitiesByIds([...candidates].filter((id) => !alreadyIn.has(id)));
  }

  async listIdentityFacts(identityIds: string[]): Promise<TIdentityListingFact[]> {
    return this.deps.listingStore.listIdentityFacts(identityIds);
  }

  async listIdentityAuthMethods(identityIds: string[]): Promise<Map<string, IdentityAuthMethod[]>> {
    return this.deps.listingStore.listAuthMethods(identityIds);
  }
}
