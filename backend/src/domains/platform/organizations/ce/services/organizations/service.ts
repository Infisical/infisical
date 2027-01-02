import { OrganizationActionScope, OrgMembershipRole } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { OrgMembershipState, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { isUserPrincipal } from "@app/lib/auth/principal";
import { groupBy, unique } from "@app/lib/fn";

import { OrgLevel } from "../../models/org-level";
import { Organization } from "../../models/organization";
import {
  TBillableActorStore,
  TIdentityOwnership,
  TListRootOrganizationsQuery,
  TOrganization,
  TOrganizationSettings,
  TOrgAiSettings,
  TOrgMfaSettings,
  TOrganizationName,
  TOrganizationPage,
  TOrganizationStore,
  TOrganizationsStores,
  TOrganizationView,
  TOrganizationWithSubOrgs,
  TOrgTree,
  TUserOrganization,
  TSubOrganization,
  TSubOrgListQuery,
  TSubOrgStore
} from "../dependencies";
import { TOrgPermissionService } from "../org-permission/service";
import { OrganizationsTransaction, TOrganizationsTransaction } from "./organizations-transaction";

// An org's root never changes, so cache it for the process. Capped so long-lived pods don't grow forever.
const ROOT_ORG_CACHE_LIMIT = 10_000;

export type TOrganizationsService = {
  // Null when the org doesn't exist.
  findRootOrgId(orgId: string): Promise<string | null>;
  // Falls back to the org itself when it doesn't exist.
  resolveRootOrgId(orgId: string): Promise<string>;
  // Not cached: name and slug can change.
  findOrganization(orgId: string): Promise<TOrganization | null>;
  findOrganizationBySlug(slug: string): Promise<TOrganization | null>;
  // Missing orgs are left out.
  listOrganizations(orgIds: string[], options?: TReadOptions): Promise<TOrganization[]>;
  // From the replica. Null for a sub-org or a missing org.
  findRootOrganization(orgId: string): Promise<Organization | null>;
  // Sub-orgs may reuse a root's slug and never match.
  findRootOrganizationBySlug(slug: string): Promise<Organization | null>;
  // Root org or sub-org. Null when it doesn't exist.
  findAnyOrganization(orgId: string): Promise<Organization | null>;
  // Null when the org doesn't exist.
  findCreatedAt(orgId: string): Promise<Date | null>;
  // The MFA settings of the org's root, whichever org of the tree is given. Null when the org does not exist.
  findRootMfaSettings(orgId: string): Promise<TOrgMfaSettings | null>;
  // The org's own settings, not its root's. Null when the org does not exist.
  findOrganizationSettings(orgId: string): Promise<TOrganizationSettings | null>;
  // AI domain only; it does the permission and connection checks. Null when the org doesn't exist.
  findAiSettings(orgId: string): Promise<TOrgAiSettings | null>;
  // AI domain only, same as findAiSettings. False when the org doesn't exist.
  updateAiSettings(orgId: string, settings: TOrgAiSettings): Promise<boolean>;
  // The root orgs enforcing MFA that the user actively belongs to, directly or through a group.
  listMfaEnforcingOrgs(userId: string): Promise<TOrgMfaSettings[]>;
  // Root orgs and sub-orgs alike. Missing orgs are left out.
  listOrgNames(orgIds: string[], options?: TReadOptions): Promise<TOrganizationName[]>;
  // The trees of the root orgs among orgIds. Sub-org ids and missing orgs are left out.
  listRootOrgTrees(orgIds: string[], options?: TReadOptions): Promise<TOrgTree[]>;
  // How long the org's sessions last: its own setting, else the instance default.
  getUserTokenExpiration(orgId: string): Promise<string>;
  // The org's root and every org under it, whichever org of the tree is given.
  listOrgTreeNames(orgId: string): Promise<TOrganizationName[]>;
  // Every org on the instance, for reads that span it (self-hosted usage).
  listAllOrgNames(options?: TReadOptions): Promise<TOrganizationName[]>;
  listRootOrganizations(query: TListRootOrganizationsQuery): Promise<TOrganizationPage>;
  // Org members in a Secret Manager/KMS project or in none. Null orgId = whole instance.
  countBillableOrgActors(orgId: string | null): Promise<{ users: number; identities: number }>;
  getBillableIdentityOwnershipBreakdown(orgId: string | null): Promise<TIdentityOwnership[]>;
  // Sub-orgs of a root. Null when it doesn't exist under that root.
  findSubOrganization(input: { rootOrgId: string; id: string }): Promise<TSubOrganization | null>;
  findSubOrganizationBySlug(input: { parentOrgId: string; slug: string }): Promise<TSubOrganization | null>;
  // A sub-org anywhere under the root, by slug.
  findSubOrganizationInRootBySlug(input: { rootOrgId: string; slug: string }): Promise<TSubOrganization | null>;
  listSubOrganizations(query: TSubOrgListQuery): Promise<{ subOrgs: TSubOrganization[]; totalCount: number }>;
  // Reads the primary since it backs a cap.
  countSubOrganizations(rootOrgId: string): Promise<number>;
  // Name and slug in one statement. Null when it doesn't exist.
  renameSubOrganization(id: string, changes: { name?: string; slug?: string }): Promise<Organization | null>;
  // The actor's org (root or sub-org), as the API returns it. orgId only picks the permission.
  getOrganization(input: { actor: TActorContext; orgId: string }): Promise<TOrganizationView>;
  // Root orgs only. Invitations are left out.
  listUserOrganizations(userId: string): Promise<TUserOrganization[]>;
  listUserOrganizationsWithSubOrgs(userId: string): Promise<TOrganizationWithSubOrgs[]>;
  // Whether the user is an admin of a root org they joined, as listUserOrganizations reads it.
  isAdminOfAnyOrg(userId: string): Promise<boolean>;
  // One-way: denials are only recorded on the new privilege system.
  upgradePrivilegeSystem(input: { actor: TActorContext; orgId: string }): Promise<TOrganizationView>;
  // For a limit check that must be atomic with its write, and for org create and delete, whose legacy orchestrators
  // (product bootstraps, other domains' cleanup) still own the transaction.
  within(tx: TTransaction): TOrganizationsTransaction;
};

export class OrganizationsService implements TOrganizationsService {
  private readonly rootOrgIds = new Map<string, string>();

  constructor(
    private readonly organizationStore: TOrganizationStore,
    private readonly billableActorStore: TBillableActorStore,
    private readonly subOrgStore: TSubOrgStore,
    private readonly transactionRunner: TTransactionRunner<TOrganizationsStores>,
    private readonly membershipService: TMembershipService,
    private readonly eventEmitterService: TEventEmitterService,
    private readonly orgPermissionService: TOrgPermissionService,
    // JWT_REFRESH_LIFETIME. Used when the org sets no session lifetime.
    private readonly defaultUserTokenExpiration: string
  ) {}

  async findRootOrgId(orgId: string): Promise<string | null> {
    const cached = this.rootOrgIds.get(orgId);
    if (cached) return cached;
    const root = await this.organizationStore.findRootOrgId(orgId);
    if (!root) return null;
    if (this.rootOrgIds.size >= ROOT_ORG_CACHE_LIMIT) {
      const oldest = this.rootOrgIds.keys().next().value;
      if (oldest !== undefined) this.rootOrgIds.delete(oldest);
    }
    this.rootOrgIds.set(orgId, root);
    return root;
  }

  async resolveRootOrgId(orgId: string): Promise<string> {
    return (await this.findRootOrgId(orgId)) ?? orgId;
  }

  findOrganization(orgId: string): Promise<TOrganization | null> {
    return this.organizationStore.findById(orgId);
  }

  findOrganizationBySlug(slug: string): Promise<TOrganization | null> {
    return this.organizationStore.findBySlug(slug);
  }

  listOrganizations(orgIds: string[], options?: TReadOptions): Promise<TOrganization[]> {
    return this.organizationStore.listByIds(unique(orgIds), options);
  }

  findRootOrganization(orgId: string): Promise<Organization | null> {
    return this.organizationStore.findRoot(orgId);
  }

  findRootOrganizationBySlug(slug: string): Promise<Organization | null> {
    return this.organizationStore.findRootBySlug(slug);
  }

  findAnyOrganization(orgId: string): Promise<Organization | null> {
    return this.organizationStore.find(orgId);
  }

  findRootMfaSettings(orgId: string): Promise<TOrgMfaSettings | null> {
    return this.organizationStore.findRootMfaSettings(orgId);
  }

  findOrganizationSettings(orgId: string): Promise<TOrganizationSettings | null> {
    return this.organizationStore.findSettings(orgId);
  }

  findAiSettings(orgId: string): Promise<TOrgAiSettings | null> {
    return this.organizationStore.findAiSettings(orgId);
  }

  updateAiSettings(orgId: string, settings: TOrgAiSettings): Promise<boolean> {
    return this.organizationStore.saveAiSettings(orgId, settings);
  }

  async listMfaEnforcingOrgs(userId: string): Promise<TOrgMfaSettings[]> {
    const memberships = await this.membershipService.listOrgMembershipsReaching(Actor.user(userId));
    const orgIds = memberships
      .filter((membership) => OrgMembershipState.of(membership).allowsSignIn)
      .map(({ orgId }) => orgId);
    return this.organizationStore.listMfaEnforcingRoots(unique(orgIds));
  }

  listOrgNames(orgIds: string[], options?: TReadOptions): Promise<TOrganizationName[]> {
    return this.organizationStore.listNamesByIds(orgIds, options);
  }

  listRootOrgTrees(orgIds: string[], options?: TReadOptions): Promise<TOrgTree[]> {
    return this.organizationStore.listRootTrees(orgIds, options);
  }

  async getUserTokenExpiration(orgId: string): Promise<string> {
    return (await this.organizationStore.findUserTokenExpiration(orgId)) ?? this.defaultUserTokenExpiration;
  }

  findCreatedAt(orgId: string): Promise<Date | null> {
    return this.organizationStore.findCreatedAt(orgId);
  }

  listOrgTreeNames(orgId: string) {
    return this.organizationStore.listOrgTreeNames(orgId);
  }

  listAllOrgNames(options?: TReadOptions) {
    return this.organizationStore.listAllOrgNames(options);
  }

  listRootOrganizations(query: TListRootOrganizationsQuery) {
    return this.organizationStore.listRootOrganizations(query);
  }

  countBillableOrgActors(orgId: string | null) {
    return this.billableActorStore.countBillableOrgActors(orgId);
  }

  getBillableIdentityOwnershipBreakdown(orgId: string | null) {
    return this.billableActorStore.getBillableIdentityOwnershipBreakdown(orgId);
  }

  findSubOrganization(input: { rootOrgId: string; id: string }) {
    return this.subOrgStore.findInRoot(input);
  }

  findSubOrganizationBySlug(input: { parentOrgId: string; slug: string }) {
    return this.subOrgStore.findByParentAndSlug(input);
  }

  findSubOrganizationInRootBySlug(input: { rootOrgId: string; slug: string }) {
    return this.subOrgStore.findInRootBySlug(input);
  }

  async listSubOrganizations({ accessibleTo, ...query }: TSubOrgListQuery) {
    if (!accessibleTo) return this.subOrgStore.list(query);
    const actor =
      accessibleTo.actorType === ActorType.USER
        ? Actor.user(accessibleTo.actorId)
        : Actor.identity(accessibleTo.actorId);
    const memberships = await this.membershipService.listOrgMembershipsReaching(actor);
    return this.subOrgStore.list({ ...query, orgIds: [...new Set(memberships.map(({ orgId }) => orgId))] });
  }

  countSubOrganizations(rootOrgId: string) {
    return this.subOrgStore.countInRoot(rootOrgId, { readFrom: ReadFrom.Primary });
  }

  renameSubOrganization(id: string, changes: { name?: string; slug?: string }) {
    return this.organizationStore.renameSubOrganization(id, changes);
  }

  async getOrganization({ actor, orgId }: { actor: TActorContext; orgId: string }): Promise<TOrganizationView> {
    await this.orgPermissionService.getOrgPermission({ actor, orgId });
    const isSubOrg = OrgLevel.of(actor.org).isSubOrg();
    const organization = await this.organizationStore.findView(actor.org.id);
    // A root org must still be a root, and a sub-org must still sit under the actor's root.
    const isInPlace = isSubOrg ? organization?.rootOrgId === actor.org.rootOrgId : !organization?.rootOrgId;
    if (!organization || !isInPlace) {
      throw new EntityNotFoundError({
        message: isSubOrg
          ? `Sub-organization with ID '${actor.org.id}' not found`
          : `Organization with ID '${actor.org.rootOrgId}' not found`
      });
    }
    return {
      ...organization,
      userTokenExpiration: organization.userTokenExpiration || this.defaultUserTokenExpiration
    };
  }

  async listUserOrganizations(userId: string): Promise<TUserOrganization[]> {
    const memberships = (await this.membershipService.listOrgMembershipsReaching(Actor.user(userId))).filter(
      (membership) => membership.viaGroupId === null && !OrgMembershipState.of(membership).isPendingInvitation
    );
    const orgs = await this.listOrgsById(memberships.map(({ orgId }) => orgId));
    return memberships.flatMap(({ orgId, roles, status, createdAt }) => {
      const org = orgs.get(orgId);
      if (!org || org.rootOrgId) return [];
      return roles.map((role) => ({ ...org, userRole: role, userStatus: status, userJoinedAt: createdAt }));
    });
  }

  async isAdminOfAnyOrg(userId: string): Promise<boolean> {
    const organizations = await this.listUserOrganizations(userId);
    return organizations.some((organization) => organization.userRole === OrgMembershipRole.Admin);
  }

  async listUserOrganizationsWithSubOrgs(userId: string): Promise<TOrganizationWithSubOrgs[]> {
    const memberships = await this.membershipService.listOrgMembershipsReaching(Actor.user(userId));
    const orgs = await this.listOrgsById(memberships.map(({ orgId }) => orgId));
    const roots = memberships.flatMap(({ orgId, viaGroupId, createdAt }) => {
      const org = orgs.get(orgId);
      return org && !org.rootOrgId && viaGroupId === null ? [{ org, userJoinedAt: createdAt }] : [];
    });
    const rootIds = new Set(roots.map(({ org }) => org.id));
    const subOrgs = unique(
      memberships.flatMap(({ orgId, createdAt }) => {
        const org = orgs.get(orgId);
        return org?.rootOrgId && rootIds.has(org.rootOrgId) ? [{ org, userJoinedAt: createdAt }] : [];
      }),
      ({ org }) => org.id
    );
    const subOrgsByRootId = groupBy(subOrgs, ({ org }) => org.rootOrgId as string);
    return roots.map(({ org, userJoinedAt }) => ({
      ...org,
      userJoinedAt,
      subOrganizations: (subOrgsByRootId[org.id] ?? []).map((subOrg) => ({
        id: subOrg.org.id,
        name: subOrg.org.name,
        slug: subOrg.org.slug,
        userJoinedAt: subOrg.userJoinedAt
      }))
    }));
  }

  private async listOrgsById(orgIds: string[]): Promise<Map<string, TOrganizationView>> {
    const orgs = await this.organizationStore.listViewsByIds(unique(orgIds));
    return new Map(orgs.map((org) => [org.id, org]));
  }

  async upgradePrivilegeSystem({ actor, orgId }: { actor: TActorContext; orgId: string }): Promise<TOrganizationView> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    if (!permission.hasRole({ slug: OrgMembershipRole.Admin })) {
      throw new PermissionDeniedError({
        message: "Insufficient privileges - only the organization admin can upgrade the privilege system."
      });
    }
    const { principal } = actor;
    if (!isUserPrincipal(principal)) {
      throw new EntityNotFoundError({ message: `User with ID '${principal.id}' not found` });
    }

    const notFound = () => new EntityNotFoundError({ message: `Organization with ID '${actor.org.id}' not found` });
    const organization = await this.organizationStore.find(actor.org.id, { readFrom: ReadFrom.Primary });
    if (!organization) throw notFound();
    organization.upgradePrivilegeSystem({ initiatedByUsername: principal.username, at: new Date() });
    if (!(await this.organizationStore.savePrivilegeSystemUpgrade(organization))) {
      throw new RuleViolationError({ message: "Privilege system already upgraded" });
    }

    const upgraded = await this.organizationStore.findView(organization.id, { readFrom: ReadFrom.Primary });
    if (!upgraded) throw notFound();
    return upgraded;
  }

  within(tx: TTransaction): TOrganizationsTransaction {
    return new OrganizationsTransaction(
      this.transactionRunner.within(tx),
      this.membershipService.within(tx),
      this.eventEmitterService.within(tx)
    );
  }
}
