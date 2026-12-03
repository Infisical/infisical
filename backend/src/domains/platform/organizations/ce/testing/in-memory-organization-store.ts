import { randomUUID } from "node:crypto";

import { OrganizationsSchema, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import type { TActorOrg } from "@app/domains/lib/actor-context";

import { Organization } from "../models/organization";
import {
  TListRootOrganizationsQuery,
  TNewSubOrganizationRow,
  TOrganization,
  TOrganizationAgeAndMembers,
  TOrgMfaSettings,
  TOrganizationName,
  TOrganizationPage,
  TOrganizationRow,
  TOrganizationSettings,
  TOrganizationStore,
  TOrganizationWithAuthMethod,
  TOrganizationWithSubOrgs,
  TOrgIdAndName,
  TUserOrganization
} from "../services/dependencies";

const toName = (org: TActorOrg): TOrganizationName => ({
  id: org.id,
  name: org.name,
  rootOrgId: org.rootOrgId === org.id ? null : org.rootOrgId
});

// A user's direct org membership, for the user org lists. Groups are not modeled: reach through a group is tested on
// Postgres.
export type TInMemoryUserMembership = {
  orgId: string;
  userId: string;
  role: string;
  status: OrgMembershipStatus | null;
  isActive: boolean;
  joinedAt: Date;
};

type TStoredOrg = TActorOrg & { slug: string; row: TOrganizationRow };

const rowFor = (org: TActorOrg, slug: string): TOrganizationRow => {
  const now = new Date();
  return OrganizationsSchema.parse({
    id: org.id,
    name: org.name,
    slug,
    createdAt: now,
    updatedAt: now,
    shouldUseNewPrivilegeSystem: org.shouldUseNewPrivilegeSystem,
    authEnforced: org.ssoPolicy.authEnforced,
    googleSsoAuthEnforced: org.ssoPolicy.googleSsoAuthEnforced,
    bypassOrgAuthEnabled: org.ssoPolicy.bypassOrgAuthEnabled,
    rootOrgId: org.rootOrgId === org.id ? null : org.rootOrgId,
    parentOrgId: org.rootOrgId === org.id ? null : org.parentOrgId
  });
};

// Sub-orgs get their root's sign-in policy, same as the real store.
export class InMemoryOrganizationStore implements TOrganizationStore {
  private readonly orgs = new Map<string, TStoredOrg>();

  readonly userMemberships: TInMemoryUserMembership[] = [];

  // orgId -> id of its newest PAM project.
  readonly pamProjects = new Map<string, string>();

  add(org: TActorOrg, slug = `org-${org.id}`): void {
    this.orgs.set(org.id, { ...org, ssoPolicy: { ...org.ssoPolicy }, slug, row: rowFor(org, slug) });
  }

  // Sub-org rows as stored, for the in-memory sub-org read store.
  subOrgRows(): TOrganizationRow[] {
    return [...this.orgs.values()].filter((org) => org.rootOrgId !== org.id).map((org) => ({ ...org.row }));
  }

  setDefaultMembershipRole(orgId: string, role: string): void {
    const org = this.orgs.get(orgId);
    if (org) org.row = { ...org.row, defaultMembershipRole: role };
  }

  setSessionSettings(orgId: string, settings: { mcpEnabled?: boolean; userTokenExpiration?: string | null }): void {
    const org = this.orgs.get(orgId);
    if (org) org.row = { ...org.row, ...settings };
  }

  setUserTokenExpiration(orgId: string, userTokenExpiration: string): void {
    const org = this.orgs.get(orgId);
    if (org) org.row = { ...org.row, userTokenExpiration };
  }

  addUserMembership(membership: Omit<TInMemoryUserMembership, "isActive"> & { isActive?: boolean }): void {
    this.userMemberships.push({ isActive: true, ...membership });
  }

  async findRootOrgId(orgId: string): Promise<string | null> {
    return this.orgs.get(orgId)?.rootOrgId ?? null;
  }

  async findBySlug(slug: string): Promise<TOrganization | null> {
    const org = [...this.orgs.values()].find((candidate) => candidate.slug === slug);
    return org ? { id: org.id, name: org.name, slug: org.slug } : null;
  }

  async findById(orgId: string): Promise<TOrganization | null> {
    const org = this.orgs.get(orgId);
    return org ? { id: org.id, name: org.name, slug: org.slug } : null;
  }

  async findActorOrg(orgId: string): Promise<TActorOrg | null> {
    const org = this.orgs.get(orgId);
    if (!org) return null;
    const { slug: _slug, row: _row, ...actorOrg } = org;
    const root = this.orgs.get(org.rootOrgId) ?? org;
    return { ...actorOrg, ssoPolicy: { ...root.ssoPolicy } };
  }

  async listOrgTreeNames(orgId: string): Promise<TOrganizationName[]> {
    const org = this.orgs.get(orgId);
    if (!org) return [];
    return [...this.orgs.values()].filter((candidate) => candidate.rootOrgId === org.rootOrgId).map(toName);
  }

  async listAllOrgNames(): Promise<TOrganizationName[]> {
    return [...this.orgs.values()].map(toName);
  }

  async listRootOrganizations(query: TListRootOrganizationsQuery): Promise<TOrganizationPage> {
    const term = query.search?.toLowerCase();
    const matches = [...this.orgs.values()]
      .filter((org) => org.rootOrgId === org.id)
      .filter((org) => !term || org.name.toLowerCase().includes(term) || org.slug.toLowerCase().includes(term))
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      organizations: matches
        .slice(query.offset, query.offset + query.limit)
        .map((org) => ({ id: org.id, name: org.name, slug: org.slug })),
      totalCount: matches.length
    };
  }

  // No SSO configs in memory, so orgAuthMethod is always "".
  // orgId -> "saml" or "oidc", the org's active SSO config; tests set it.
  readonly authMethods = new Map<string, string>();

  async findWithAuthMethod(orgId: string): Promise<TOrganizationWithAuthMethod | null> {
    const org = this.orgs.get(orgId);
    return org ? { ...org.row, orgAuthMethod: this.authMethods.get(orgId) ?? "" } : null;
  }

  async findRootWithAuthMethod(orgId: string): Promise<TOrganizationWithAuthMethod | null> {
    const org = this.orgs.get(orgId);
    if (!org || org.rootOrgId !== org.id) return null;
    return { ...org.row, orgAuthMethod: this.authMethods.get(orgId) ?? "" };
  }

  async findRootBySlugWithAuthMethod(slug: string): Promise<TOrganizationWithAuthMethod | null> {
    const org = [...this.orgs.values()].find(
      (candidate) => candidate.slug === slug && candidate.rootOrgId === candidate.id
    );
    return org ? { ...org.row, orgAuthMethod: this.authMethods.get(org.id) ?? "" } : null;
  }

  async findSubOrg(rootOrgId: string, subOrgId: string): Promise<TOrganizationRow | null> {
    const org = this.orgs.get(subOrgId);
    return org && org.id !== org.rootOrgId && org.rootOrgId === rootOrgId ? { ...org.row } : null;
  }

  async findLatestPamProjectId(orgId: string): Promise<string | null> {
    return this.pamProjects.get(orgId) ?? null;
  }

  async listUserOrganizations(userId: string): Promise<TUserOrganization[]> {
    return this.userMemberships.flatMap((membership) => {
      const org = this.orgs.get(membership.orgId);
      if (membership.userId !== userId || !org || org.rootOrgId !== org.id) return [];
      return [
        {
          ...org.row,
          orgAuthMethod: "",
          userRole: membership.role,
          userStatus: membership.status,
          userJoinedAt: membership.joinedAt
        }
      ];
    });
  }

  async listUserOrganizationsWithSubOrgs(userId: string): Promise<TOrganizationWithSubOrgs[]> {
    const mine = this.userMemberships.filter((membership) => membership.userId === userId);
    return mine.flatMap((membership) => {
      const org = this.orgs.get(membership.orgId);
      if (!org || org.rootOrgId !== org.id) return [];
      const subOrganizations = mine.flatMap((subMembership) => {
        const subOrg = this.orgs.get(subMembership.orgId);
        if (!subOrg || subOrg.id === subOrg.rootOrgId || subOrg.rootOrgId !== org.id) return [];
        return [{ id: subOrg.id, name: subOrg.name, slug: subOrg.slug, userJoinedAt: subMembership.joinedAt }];
      });
      return [{ ...org.row, orgAuthMethod: "", userJoinedAt: membership.joinedAt, subOrganizations }];
    });
  }

  async countJoinedRootOrgsCreatedBy(userId: string): Promise<number> {
    return [...this.orgs.values()].filter(
      (org) =>
        org.rootOrgId === org.id &&
        org.row.createdByUserId === userId &&
        this.userMemberships.some(
          (membership) =>
            membership.orgId === org.id &&
            membership.userId === userId &&
            membership.isActive &&
            membership.status === OrgMembershipStatus.Accepted
        )
    ).length;
  }

  // orgId -> the MFA settings changed from the defaults; set on a root org.
  readonly mfaSettings = new Map<string, Omit<TOrgMfaSettings, "id">>();

  private mfaSettingsOf(rootOrgId: string): TOrgMfaSettings {
    return {
      enforceMfa: false,
      allowedMfaMethods: null,
      ssoMfaTrust: "none",
      ...this.mfaSettings.get(rootOrgId),
      id: rootOrgId
    };
  }

  async findSettings(orgId: string): Promise<TOrganizationSettings | null> {
    const org = this.orgs.get(orgId);
    if (!org) return null;
    const { enforceMfa, allowedMfaMethods, ssoMfaTrust } = this.mfaSettingsOf(orgId);
    return {
      id: org.id,
      name: org.name,
      rootOrgId: org.row.rootOrgId ?? null,
      mcpEnabled: org.row.mcpEnabled,
      userTokenExpiration: org.row.userTokenExpiration || null,
      enforceMfa,
      allowedMfaMethods,
      ssoMfaTrust,
      requireGatewayPools: org.row.requireGatewayPools ?? false
    };
  }

  async findRootMfaSettings(orgId: string): Promise<TOrgMfaSettings | null> {
    const org = this.orgs.get(orgId);
    return org ? this.mfaSettingsOf(org.rootOrgId) : null;
  }

  async listMfaEnforcingRootOrgsForUser(userId: string): Promise<TOrgMfaSettings[]> {
    const rootOrgIds = new Set(
      this.userMemberships
        .filter(
          (membership) =>
            membership.userId === userId &&
            membership.isActive &&
            (membership.status === OrgMembershipStatus.Accepted || membership.status === null)
        )
        .flatMap((membership) => {
          const org = this.orgs.get(membership.orgId);
          return org ? [org.rootOrgId] : [];
        })
    );
    return [...rootOrgIds].map((id) => this.mfaSettingsOf(id)).filter((settings) => settings.enforceMfa);
  }

  // Ghost users, groups and temporary roles are not modeled; those cases are tested on Postgres.
  async listOrgsWhereUserIsLastMember(userId: string): Promise<TOrgIdAndName[]> {
    const canSignIn = (membership: TInMemoryUserMembership) =>
      membership.isActive && membership.status !== OrgMembershipStatus.Invited;
    const orgIds = new Set(
      this.userMemberships
        .filter((membership) => membership.userId === userId && canSignIn(membership))
        .map((membership) => membership.orgId)
    );
    return [...orgIds].flatMap((orgId) => {
      const org = this.orgs.get(orgId);
      if (!org || org.rootOrgId !== org.id) return [];
      const someoneElse = this.userMemberships.some(
        (membership) =>
          membership.userId !== userId && canSignIn(membership) && this.orgs.get(membership.orgId)?.rootOrgId === org.id
      );
      return someoneElse ? [] : [{ id: org.id, name: org.name }];
    });
  }

  async listNotifiableAdminUserIds(orgId: string): Promise<string[]> {
    return this.userMemberships
      .filter(
        (membership) =>
          membership.orgId === orgId &&
          membership.role === OrgMembershipRole.Admin &&
          membership.status !== OrgMembershipStatus.Invited
      )
      .map((membership) => membership.userId);
  }

  async listOrgsWhereUserIsLastAdmin(userId: string): Promise<TOrganizationName[]> {
    const isActiveAdmin = (membership: TInMemoryUserMembership) =>
      membership.isActive && membership.role === OrgMembershipRole.Admin;
    const orgIds = new Set(
      this.userMemberships
        .filter(
          (membership) =>
            membership.userId === userId &&
            isActiveAdmin(membership) &&
            membership.status !== OrgMembershipStatus.Invited
        )
        .map((membership) => membership.orgId)
    );
    return [...orgIds].flatMap((orgId) => {
      const org = this.orgs.get(orgId);
      const otherAdmin = this.userMemberships.some(
        (membership) => membership.orgId === orgId && membership.userId !== userId && isActiveAdmin(membership)
      );
      return !org || otherAdmin ? [] : [toName(org)];
    });
  }

  async findDefaultMembershipRole(orgId: string): Promise<string | null> {
    return this.orgs.get(orgId)?.row.defaultMembershipRole ?? null;
  }

  async findUserTokenExpiration(orgId: string): Promise<string | null> {
    return this.orgs.get(orgId)?.row.userTokenExpiration || null;
  }

  // Users aren't modeled here, so no member counts as a ghost.
  async findAgeAndMemberCount(orgId: string): Promise<TOrganizationAgeAndMembers | null> {
    const org = this.orgs.get(orgId);
    if (!org) return null;
    const memberCount = this.userMemberships.filter(
      (membership) =>
        membership.orgId === orgId && membership.isActive && membership.status === OrgMembershipStatus.Accepted
    ).length;
    return { createdAt: org.row.createdAt, memberCount };
  }

  async insert(organization: Organization): Promise<TOrganizationRow> {
    const record = organization.toJSON();
    const now = new Date();
    const row = OrganizationsSchema.parse({
      id: record.id,
      name: record.name,
      slug: record.slug,
      createdByUserId: record.createdByUserId,
      orgWideSecretValueTrackingEnabled: record.orgWideSecretValueTrackingEnabled,
      rootOrgId: null,
      parentOrgId: null,
      createdAt: now,
      updatedAt: now
    });
    this.orgs.set(record.id, {
      id: record.id,
      name: record.name,
      rootOrgId: record.id,
      parentOrgId: record.id,
      shouldUseNewPrivilegeSystem: row.shouldUseNewPrivilegeSystem,
      ssoPolicy: { authEnforced: false, googleSsoAuthEnforced: false, bypassOrgAuthEnabled: false },
      slug: row.slug,
      row
    });
    return { ...row };
  }

  async insertSubOrganization(subOrg: TNewSubOrganizationRow): Promise<TOrganizationRow> {
    const now = new Date();
    const row = OrganizationsSchema.parse({
      id: randomUUID(),
      orgWideSecretValueTrackingEnabled: true,
      ...subOrg,
      createdAt: now,
      updatedAt: now
    });
    this.orgs.set(row.id, {
      id: row.id,
      name: row.name,
      rootOrgId: subOrg.rootOrgId,
      parentOrgId: subOrg.parentOrgId,
      shouldUseNewPrivilegeSystem: row.shouldUseNewPrivilegeSystem,
      ssoPolicy: { authEnforced: false, googleSsoAuthEnforced: false, bypassOrgAuthEnabled: false },
      slug: row.slug,
      row
    });
    return { ...row };
  }

  async renameSubOrganization(id: string, changes: { name?: string; slug?: string }) {
    const org = this.orgs.get(id);
    if (!org) return null;
    const row = { ...org.row, ...changes, updatedAt: new Date() };
    this.orgs.set(id, { ...org, name: row.name, slug: row.slug, row });
    return { ...row };
  }

  // Sub-orgs and memberships go with it, like the foreign key cascade.
  async deleteById(orgId: string): Promise<TOrganizationRow | null> {
    const org = this.orgs.get(orgId);
    if (!org) return null;
    [...this.orgs.values()]
      .filter((candidate) => candidate.rootOrgId === orgId)
      .forEach((candidate) => this.orgs.delete(candidate.id));
    this.orgs.delete(orgId);
    const kept = this.userMemberships.filter((membership) => this.orgs.has(membership.orgId));
    this.userMemberships.splice(0, this.userMemberships.length, ...kept);
    return { ...org.row };
  }

  async markPrivilegeSystemUpgraded(
    orgId: string,
    { initiatedByUsername, at }: { initiatedByUsername: string; at: Date }
  ): Promise<TOrganizationRow | null> {
    const org = this.orgs.get(orgId);
    if (!org || org.row.shouldUseNewPrivilegeSystem) return null;
    const row = {
      ...org.row,
      shouldUseNewPrivilegeSystem: true,
      privilegeUpgradeInitiatedAt: at,
      privilegeUpgradeInitiatedByUsername: initiatedByUsername,
      updatedAt: at
    };
    this.orgs.set(orgId, { ...org, shouldUseNewPrivilegeSystem: true, row });
    return { ...row };
  }

  // For an in-memory transaction runner's rollback.
  snapshot(): unknown {
    return { orgs: new Map(this.orgs), userMemberships: [...this.userMemberships] };
  }

  restore(snapshot: unknown): void {
    const { orgs, userMemberships } = snapshot as {
      orgs: Map<string, TStoredOrg>;
      userMemberships: TInMemoryUserMembership[];
    };
    this.orgs.clear();
    orgs.forEach((org, id) => this.orgs.set(id, org));
    this.userMemberships.splice(0, this.userMemberships.length, ...userMemberships);
  }
}
