import { OrganizationActionScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { isUserPrincipal } from "@app/lib/auth/principal";
import { groupBy, unique } from "@app/lib/fn";

import { OrgLevel } from "../../models/org-level";
import {
  TBillableActorStore,
  TIdentityOwnership,
  TListRootOrganizationsQuery,
  TOrganization,
  TOrganizationSettings,
  TOrgMfaSettings,
  TOrganizationName,
  TOrganizationPage,
  TOrganizationRow,
  TOrganizationStore,
  TOrganizationsStores,
  TOrganizationWithAuthMethod,
  TOrganizationWithSubOrgs,
  TOrgTree,
  TOrgAuthMethodDirectory,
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
  // A root org's row with its active SSO method ("saml", "oidc" or ""), from the replica. Null for a sub-org or a missing
  // org.
  findRootOrganization(orgId: string): Promise<TOrganizationWithAuthMethod | null>;
  // The root org with this slug, as findRootOrganization reads it. Sub-orgs may reuse a root's slug and never match.
  findRootOrganizationBySlug(slug: string): Promise<TOrganizationWithAuthMethod | null>;
  // The org's own row, root or sub-org, with its active SSO method ("saml", "oidc" or ""), for mail that sends people
  // to sign in to it. Null when it doesn't exist.
  findOrganizationWithAuthMethod(orgId: string): Promise<TOrganizationWithAuthMethod | null>;
  // Any org's own row, root or sub-org. Null when it doesn't exist.
  findOrganizationRow(orgId: string): Promise<TOrganizationRow | null>;
  // When the org was created. Null when it doesn't exist.
  findCreatedAt(orgId: string): Promise<Date | null>;
  // The MFA settings of the org's root, whichever org of the tree is given. Null when the org does not exist.
  findRootMfaSettings(orgId: string): Promise<TOrgMfaSettings | null>;
  // The org's own settings, not its root's. Null when the org does not exist.
  findOrganizationSettings(orgId: string): Promise<TOrganizationSettings | null>;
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
  listAllOrgNames(): Promise<TOrganizationName[]>;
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
  // Name and slug in one statement. Null when it doesn't exist.
  renameSubOrganization(id: string, changes: { name?: string; slug?: string }): Promise<TOrganizationRow | null>;
  // The actor's org (root or sub-org). orgId only picks the permission.
  getOrganization(input: { actor: TActorContext; orgId: string }): Promise<TOrganizationRow>;
  // Root orgs only. Invitations are left out.
  listUserOrganizations(userId: string): Promise<TUserOrganization[]>;
  listUserOrganizationsWithSubOrgs(userId: string): Promise<TOrganizationWithSubOrgs[]>;
  // One-way: denials are only recorded on the new privilege system.
  upgradePrivilegeSystem(input: { actor: TActorContext; orgId: string }): Promise<TOrganizationRow>;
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
    private readonly defaultUserTokenExpiration: string,
    private readonly orgAuthMethodDirectory: TOrgAuthMethodDirectory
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

  async findRootOrganization(orgId: string): Promise<TOrganizationWithAuthMethod | null> {
    return this.withAuthMethod(await this.organizationStore.findRootRow(orgId));
  }

  async findRootOrganizationBySlug(slug: string): Promise<TOrganizationWithAuthMethod | null> {
    return this.withAuthMethod(await this.organizationStore.findRootRowBySlug(slug));
  }

  async findOrganizationWithAuthMethod(orgId: string): Promise<TOrganizationWithAuthMethod | null> {
    return this.withAuthMethod(await this.organizationStore.findRow(orgId));
  }

  findOrganizationRow(orgId: string): Promise<TOrganizationRow | null> {
    return this.organizationStore.findRow(orgId);
  }

  findRootMfaSettings(orgId: string): Promise<TOrgMfaSettings | null> {
    return this.organizationStore.findRootMfaSettings(orgId);
  }

  findOrganizationSettings(orgId: string): Promise<TOrganizationSettings | null> {
    return this.organizationStore.findSettings(orgId);
  }

  async listMfaEnforcingOrgs(userId: string): Promise<TOrgMfaSettings[]> {
    const memberships = await this.membershipService.listOrgMembershipsReaching(Actor.user(userId));
    const orgIds = memberships
      .filter(({ isActive, status }) => isActive && (status === null || status === OrgMembershipStatus.Accepted))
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

  listAllOrgNames() {
    return this.organizationStore.listAllOrgNames();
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

  renameSubOrganization(id: string, changes: { name?: string; slug?: string }) {
    return this.organizationStore.renameSubOrganization(id, changes);
  }

  async getOrganization({ actor, orgId }: { actor: TActorContext; orgId: string }): Promise<TOrganizationRow> {
    await this.orgPermissionService.getOrgPermission({ actor, orgId });
    const { rootOrgId, id: actorOrgId } = actor.org;

    const rootOrg = await this.organizationStore.findRootRow(rootOrgId);
    if (!rootOrg) throw new EntityNotFoundError({ message: `Organization with ID '${rootOrgId}' not found` });

    let organization: TOrganizationRow = rootOrg;
    if (OrgLevel.of(actor.org).isSubOrg()) {
      const subOrg = await this.organizationStore.findSubOrg(rootOrgId, actorOrgId);
      if (!subOrg) throw new EntityNotFoundError({ message: `Sub-organization with ID '${actorOrgId}' not found` });
      organization = subOrg;
    }

    return {
      ...organization,
      userTokenExpiration: organization.userTokenExpiration || this.defaultUserTokenExpiration
    };
  }

  async listUserOrganizations(userId: string): Promise<TUserOrganization[]> {
    const memberships = (await this.membershipService.listOrgMembershipsReaching(Actor.user(userId))).filter(
      ({ viaGroupId, status }) => viaGroupId === null && status !== OrgMembershipStatus.Invited
    );
    const orgs = await this.listOrgsById(memberships.map(({ orgId }) => orgId));
    return memberships.flatMap(({ orgId, roles, status, createdAt }) => {
      const org = orgs.get(orgId);
      if (!org || org.rootOrgId) return [];
      return roles.map((role) => ({ ...org, userRole: role, userStatus: status, userJoinedAt: createdAt }));
    });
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

  private async listOrgsById(orgIds: string[]): Promise<Map<string, TOrganizationWithAuthMethod>> {
    const orgs = await this.organizationStore.listRowsByIds(unique(orgIds));
    // Callers return a sub-org's id, name and slug only, never its method.
    const authMethods = await this.findAuthMethods(orgs.filter((org) => !org.rootOrgId));
    return new Map(orgs.map((org) => [org.id, { ...org, orgAuthMethod: authMethods.get(org.id) ?? "" }]));
  }

  private async withAuthMethod(org: TOrganizationRow | null): Promise<TOrganizationWithAuthMethod | null> {
    if (!org) return null;
    const authMethods = await this.findAuthMethods([org]);
    return { ...org, orgAuthMethod: authMethods.get(org.id) ?? "" };
  }

  private async findAuthMethods(orgs: TOrganizationRow[]): Promise<Map<string, string>> {
    if (!orgs.length) return new Map();
    return this.orgAuthMethodDirectory.findOrgAuthMethods(orgs.map((org) => org.id));
  }

  async upgradePrivilegeSystem({ actor, orgId }: { actor: TActorContext; orgId: string }): Promise<TOrganizationRow> {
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

    const upgraded = await this.organizationStore.markPrivilegeSystemUpgraded(actor.org.id, {
      initiatedByUsername: principal.username,
      at: new Date()
    });
    if (upgraded) return upgraded;
    if (await this.organizationStore.findById(actor.org.id)) {
      throw new RuleViolationError({ message: "Privilege system already upgraded" });
    }
    throw new EntityNotFoundError({ message: `Organization with ID '${actor.org.id}' not found` });
  }

  within(tx: TTransaction): TOrganizationsTransaction {
    return new OrganizationsTransaction(
      this.transactionRunner.within(tx),
      this.membershipService.within(tx),
      this.eventEmitterService.within(tx)
    );
  }
}
