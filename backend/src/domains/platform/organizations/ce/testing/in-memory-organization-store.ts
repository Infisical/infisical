import { OrganizationsSchema } from "@app/db/schemas";
import type { TActorOrg } from "@app/domains/lib/actor-context";

import { Organization } from "../models/organization";
import {
  TListRootOrganizationsQuery,
  TNewSubOrganizationRow,
  TOrganization,
  TOrgMfaSettings,
  TOrganizationName,
  TOrganizationPage,
  TOrganizationRow,
  TOrganizationSettings,
  TOrganizationStore,
  TOrgAuthMethodDirectory,
  TOrgTree
} from "../services/dependencies";

const toName = (org: TActorOrg): TOrganizationName => ({
  id: org.id,
  name: org.name,
  rootOrgId: org.rootOrgId === org.id ? null : org.rootOrgId
});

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

  add(org: TActorOrg, slug = `org-${org.id}`): void {
    this.orgs.set(org.id, { ...org, ssoPolicy: { ...org.ssoPolicy }, slug, row: rowFor(org, slug) });
  }

  // For InMemorySubOrgStore.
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

  async listNamesByIds(orgIds: string[]): Promise<TOrganizationName[]> {
    return [...new Set(orgIds)].flatMap((orgId) => {
      const org = this.orgs.get(orgId);
      return org ? [toName(org)] : [];
    });
  }

  async listRootTrees(orgIds: string[]): Promise<TOrgTree[]> {
    return [...new Set(orgIds)].flatMap((orgId) => {
      const root = this.orgs.get(orgId);
      if (!root || root.rootOrgId !== root.id) return [];
      const subOrgIds = [...this.orgs.values()]
        .filter((org) => org.rootOrgId === root.id && org.id !== root.id)
        .map((org) => org.id);
      return [{ id: root.id, name: root.name, orgIds: [root.id, ...subOrgIds] }];
    });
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

  // orgId -> "saml", "oidc" or "ldap", what the org auth method directory build-organizations registers reports; tests
  // set it.
  readonly authMethods = new Map<string, string>();

  async findRow(orgId: string): Promise<TOrganizationRow | null> {
    const org = this.orgs.get(orgId);
    return org ? { ...org.row } : null;
  }

  async findRootRow(orgId: string): Promise<TOrganizationRow | null> {
    const org = this.orgs.get(orgId);
    return org && org.rootOrgId === org.id ? { ...org.row } : null;
  }

  async findRootRowBySlug(slug: string): Promise<TOrganizationRow | null> {
    const org = [...this.orgs.values()].find(
      (candidate) => candidate.slug === slug && candidate.rootOrgId === candidate.id
    );
    return org ? { ...org.row } : null;
  }

  async findSubOrg(rootOrgId: string, subOrgId: string): Promise<TOrganizationRow | null> {
    const org = this.orgs.get(subOrgId);
    return org && org.id !== org.rootOrgId && org.rootOrgId === rootOrgId ? { ...org.row } : null;
  }

  async listByIds(orgIds: string[]): Promise<TOrganization[]> {
    return [...new Set(orgIds)].flatMap((orgId) => {
      const org = this.orgs.get(orgId);
      return org ? [{ id: org.id, name: org.name, slug: org.slug }] : [];
    });
  }

  async listRowsByIds(orgIds: string[]): Promise<TOrganizationRow[]> {
    return [...new Set(orgIds)].flatMap((orgId) => {
      const org = this.orgs.get(orgId);
      return org ? [{ ...org.row }] : [];
    });
  }

  readonly orgAuthMethodDirectory: TOrgAuthMethodDirectory = {
    findOrgAuthMethods: async (orgIds) =>
      new Map(
        orgIds.flatMap((orgId) => {
          const method = this.authMethods.get(orgId);
          return method ? [[orgId, method] as const] : [];
        })
      )
  };

  async listMfaEnforcingRoots(orgIds: string[]): Promise<TOrgMfaSettings[]> {
    const rootOrgIds = new Set(
      orgIds.flatMap((orgId) => {
        const org = this.orgs.get(orgId);
        return org ? [org.rootOrgId] : [];
      })
    );
    return [...rootOrgIds].map((id) => this.mfaSettingsOf(id)).filter((settings) => settings.enforceMfa);
  }

  async listRootOrgIdsCreatedBy(userId: string): Promise<string[]> {
    return [...this.orgs.values()]
      .filter((org) => org.rootOrgId === org.id && org.row.createdByUserId === userId)
      .map((org) => org.id);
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

  async findDefaultMembershipRole(orgId: string): Promise<string | null> {
    return this.orgs.get(orgId)?.row.defaultMembershipRole ?? null;
  }

  async findUserTokenExpiration(orgId: string): Promise<string | null> {
    return this.orgs.get(orgId)?.row.userTokenExpiration || null;
  }

  async findCreatedAt(orgId: string): Promise<Date | null> {
    return this.orgs.get(orgId)?.row.createdAt ?? null;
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
    if (!org || org.rootOrgId === org.id) return null;
    const row = { ...org.row, ...changes, updatedAt: new Date() };
    this.orgs.set(id, { ...org, name: row.name, slug: row.slug, row });
    return { ...row };
  }

  // Mirrors the foreign key cascade: sub-orgs go too.
  async deleteById(orgId: string): Promise<TOrganizationRow | null> {
    const org = this.orgs.get(orgId);
    if (!org) return null;
    [...this.orgs.values()]
      .filter((candidate) => candidate.rootOrgId === orgId)
      .forEach((candidate) => this.orgs.delete(candidate.id));
    this.orgs.delete(orgId);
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
    return new Map(this.orgs);
  }

  restore(snapshot: unknown): void {
    this.orgs.clear();
    (snapshot as Map<string, TStoredOrg>).forEach((org, id) => this.orgs.set(id, org));
  }
}
