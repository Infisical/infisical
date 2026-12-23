import { OrganizationsSchema } from "@app/db/schemas";
import type { TActorOrg } from "@app/domains/lib/actor-context";

import { Organization } from "../models/organization";
import {
  TListRootOrganizationsQuery,
  TOrganization,
  TOrgAiSettings,
  TOrgMfaSettings,
  TOrganizationName,
  TOrganizationPage,
  TOrganizationSettings,
  TOrganizationStore,
  TOrganizationView,
  TOrgTree
} from "../services/dependencies";

const toName = (org: TActorOrg): TOrganizationName => ({
  id: org.id,
  name: org.name,
  rootOrgId: org.rootOrgId === org.id ? null : org.rootOrgId
});

const toModel = (row: TOrganizationView): Organization =>
  Organization.restore({
    ...row,
    rootOrgId: row.rootOrgId ?? null,
    parentOrgId: row.parentOrgId ?? null,
    createdByUserId: row.createdByUserId ?? null,
    privilegeUpgradeInitiatedAt: row.privilegeUpgradeInitiatedAt ?? null,
    privilegeUpgradeInitiatedByUsername: row.privilegeUpgradeInitiatedByUsername ?? null
  });

type TStoredOrg = TActorOrg & { slug: string; row: TOrganizationView };

const rowFor = (org: TActorOrg, slug: string): TOrganizationView => {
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
  subOrgRows(): TOrganizationView[] {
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

  async findOldestRootOrgId(): Promise<string | null> {
    const roots = [...this.orgs.values()].filter((org) => org.rootOrgId === org.id);
    roots.sort((a, b) => a.row.createdAt.getTime() - b.row.createdAt.getTime() || a.id.localeCompare(b.id));
    return roots[0]?.id ?? null;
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

  async find(orgId: string): Promise<Organization | null> {
    const org = this.orgs.get(orgId);
    return org ? toModel(org.row) : null;
  }

  async findRoot(orgId: string): Promise<Organization | null> {
    const org = this.orgs.get(orgId);
    return org && org.rootOrgId === org.id ? toModel(org.row) : null;
  }

  async findRootBySlug(slug: string): Promise<Organization | null> {
    const org = [...this.orgs.values()].find(
      (candidate) => candidate.slug === slug && candidate.rootOrgId === candidate.id
    );
    return org ? toModel(org.row) : null;
  }

  async findView(orgId: string): Promise<TOrganizationView | null> {
    const org = this.orgs.get(orgId);
    return org ? { ...org.row } : null;
  }

  async listByIds(orgIds: string[]): Promise<TOrganization[]> {
    return [...new Set(orgIds)].flatMap((orgId) => {
      const org = this.orgs.get(orgId);
      return org ? [{ id: org.id, name: org.name, slug: org.slug }] : [];
    });
  }

  async listViewsByIds(orgIds: string[]): Promise<TOrganizationView[]> {
    return [...new Set(orgIds)].flatMap((orgId) => {
      const org = this.orgs.get(orgId);
      return org ? [{ ...org.row }] : [];
    });
  }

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

  async findAiSettings(orgId: string): Promise<TOrgAiSettings | null> {
    const org = this.orgs.get(orgId);
    return org ? { connectionId: org.row.aiConnectionId ?? null, model: org.row.aiModel ?? null } : null;
  }

  async saveAiSettings(orgId: string, { connectionId, model }: TOrgAiSettings): Promise<boolean> {
    const org = this.orgs.get(orgId);
    if (!org) return false;
    this.orgs.set(orgId, { ...org, row: { ...org.row, aiConnectionId: connectionId, aiModel: model } });
    return true;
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

  async insert(organization: Organization): Promise<Organization> {
    const record = organization.toJSON();
    const row = OrganizationsSchema.parse({
      id: record.id,
      name: record.name,
      slug: record.slug,
      createdByUserId: record.createdByUserId,
      orgWideSecretValueTrackingEnabled: record.orgWideSecretValueTrackingEnabled,
      rootOrgId: record.rootOrgId,
      parentOrgId: record.parentOrgId,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt
    });
    this.orgs.set(record.id, {
      id: record.id,
      name: record.name,
      rootOrgId: record.rootOrgId ?? record.id,
      parentOrgId: record.parentOrgId ?? record.id,
      shouldUseNewPrivilegeSystem: row.shouldUseNewPrivilegeSystem,
      ssoPolicy: { authEnforced: false, googleSsoAuthEnforced: false, bypassOrgAuthEnabled: false },
      slug: row.slug,
      row
    });
    return toModel(row);
  }

  async renameSubOrganization(id: string, changes: { name?: string; slug?: string }): Promise<Organization | null> {
    const org = this.orgs.get(id);
    if (!org || org.rootOrgId === org.id) return null;
    const row = { ...org.row, ...changes, updatedAt: new Date() };
    this.orgs.set(id, { ...org, name: row.name, slug: row.slug, row });
    return toModel(row);
  }

  // Mirrors the foreign key cascade: sub-orgs go too.
  async deleteById(orgId: string): Promise<TOrganizationView | null> {
    const org = this.orgs.get(orgId);
    if (!org) return null;
    [...this.orgs.values()]
      .filter((candidate) => candidate.rootOrgId === orgId)
      .forEach((candidate) => this.orgs.delete(candidate.id));
    this.orgs.delete(orgId);
    return { ...org.row };
  }

  async savePrivilegeSystemUpgrade(organization: Organization): Promise<boolean> {
    const { id, privilegeUpgradeInitiatedAt, privilegeUpgradeInitiatedByUsername, updatedAt } = organization.toJSON();
    const org = this.orgs.get(id);
    if (!org || org.row.shouldUseNewPrivilegeSystem) return false;
    const row = {
      ...org.row,
      shouldUseNewPrivilegeSystem: true,
      privilegeUpgradeInitiatedAt,
      privilegeUpgradeInitiatedByUsername,
      updatedAt
    };
    this.orgs.set(id, { ...org, shouldUseNewPrivilegeSystem: true, row });
    return true;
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
