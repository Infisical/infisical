/* eslint-disable class-methods-use-this */
import { OrgMembershipRole } from "@app/db/schemas";

import { Organization, TOrganizationRecord } from "../models/organization";
import {
  TOrganizationSettings,
  TOrganizationWithSubOrgs,
  TOrgAiSettings,
  TOrgMfaSettings,
  TSubOrganization
} from "../services/dependencies";
import { TOrganizationsService } from "../services/organizations/service";

// Every org is its own root and counts are zero until a test sets a root or overrides a method.
export class FakeOrganizationsService implements TOrganizationsService {
  // orgId -> rootOrgId. Once non-empty, orgs missing from it don't exist.
  roots = new Map<string, string>();

  setRoot(orgId: string, rootOrgId: string) {
    this.roots.set(orgId, rootOrgId);
    return this;
  }

  findRootOrgId: TOrganizationsService["findRootOrgId"] = async (orgId) =>
    this.roots.size ? (this.roots.get(orgId) ?? null) : orgId;

  resolveRootOrgId: TOrganizationsService["resolveRootOrgId"] = async (orgId) =>
    (await this.findRootOrgId(orgId)) ?? orgId;

  // Orgs findOrganization treats as missing.
  missing = new Set<string>();

  findOrganization: TOrganizationsService["findOrganization"] = async (orgId) =>
    this.missing.has(orgId) ? null : { id: orgId, name: `org ${orgId}`, slug: `org-${orgId}` };

  listOrganizations: TOrganizationsService["listOrganizations"] = async (orgIds) =>
    (await Promise.all([...new Set(orgIds)].map((orgId) => this.findOrganization(orgId)))).flatMap((org) =>
      org ? [org] : []
    );

  // orgId -> overrides of the org findAnyOrganization returns (name, slug, rootOrgId, ...).
  orgs = new Map<string, Partial<TOrganizationRecord>>();

  findAnyOrganization: TOrganizationsService["findAnyOrganization"] = async (orgId) => {
    if (this.missing.has(orgId)) return null;
    const now = new Date();
    return Organization.restore({
      id: orgId,
      name: `org ${orgId}`,
      slug: `org-${orgId}`,
      rootOrgId: null,
      parentOrgId: null,
      createdByUserId: null,
      orgWideSecretValueTrackingEnabled: true,
      shouldUseNewPrivilegeSystem: true,
      privilegeUpgradeInitiatedAt: null,
      privilegeUpgradeInitiatedByUsername: null,
      createdAt: now,
      updatedAt: now,
      ...this.orgs.get(orgId)
    });
  };

  // Root orgs only: an org whose root is another org reads as missing, as do slugs missing from rootSlugs.
  findRootOrganization: TOrganizationsService["findRootOrganization"] = async (orgId) => {
    if ((await this.findRootOrgId(orgId)) !== orgId) return null;
    return this.findAnyOrganization(orgId);
  };

  // slug -> root org id; slugs missing from it don't exist.
  rootSlugs = new Map<string, string>();

  findRootOrganizationBySlug: TOrganizationsService["findRootOrganizationBySlug"] = async (slug) => {
    const orgId = this.rootSlugs.get(slug);
    return orgId ? this.findRootOrganization(orgId) : null;
  };

  // slug -> org; slugs missing from it don't exist.
  slugs = new Map<string, { id: string; name: string; slug: string }>();

  findOrganizationBySlug: TOrganizationsService["findOrganizationBySlug"] = async (slug) =>
    this.slugs.get(slug) ?? null;

  // orgId -> creation time; orgs missing from it don't exist.
  createdAt = new Map<string, Date>();

  // orgId -> the org's own session lifetime; others get defaultUserTokenExpiration.
  userTokenExpirations = new Map<string, string>();

  defaultUserTokenExpiration = "90d";

  getUserTokenExpiration: TOrganizationsService["getUserTokenExpiration"] = async (orgId) =>
    this.userTokenExpirations.get(orgId) ?? this.defaultUserTokenExpiration;

  // orgId -> the MFA settings of its root; orgs missing from it don't exist.
  mfaSettings = new Map<string, TOrgMfaSettings>();

  // userId -> the root orgs enforcing MFA that the user belongs to.
  mfaEnforcingOrgs = new Map<string, TOrgMfaSettings[]>();

  findRootMfaSettings: TOrganizationsService["findRootMfaSettings"] = async (orgId) =>
    this.mfaSettings.get(orgId) ?? null;

  // orgId -> the org's own settings; orgs missing from it don't exist.
  settings = new Map<string, TOrganizationSettings>();

  findOrganizationSettings: TOrganizationsService["findOrganizationSettings"] = async (orgId) =>
    this.settings.get(orgId) ?? null;

  // orgId -> the org's AI settings; an org not in it has AI off.
  aiSettings = new Map<string, TOrgAiSettings>();

  findAiSettings: TOrganizationsService["findAiSettings"] = async (orgId) =>
    this.missing.has(orgId) ? null : (this.aiSettings.get(orgId) ?? { connectionId: null, model: null });

  updateAiSettings: TOrganizationsService["updateAiSettings"] = async (orgId, settings) => {
    if (this.missing.has(orgId)) return false;
    this.aiSettings.set(orgId, { ...settings });
    return true;
  };

  listMfaEnforcingOrgs: TOrganizationsService["listMfaEnforcingOrgs"] = async (userId) =>
    this.mfaEnforcingOrgs.get(userId) ?? [];

  findCreatedAt: TOrganizationsService["findCreatedAt"] = async (orgId) => this.createdAt.get(orgId) ?? null;

  // What the name lists return; tests set it.
  orgNames: { id: string; name: string; rootOrgId: string | null }[] = [];

  listOrgNames: TOrganizationsService["listOrgNames"] = async (orgIds) =>
    this.orgNames.filter((org) => orgIds.includes(org.id));

  // Built from orgNames: an org without a rootOrgId is a root.
  listRootOrgTrees: TOrganizationsService["listRootOrgTrees"] = async (orgIds) =>
    this.orgNames
      .filter((org) => !org.rootOrgId && orgIds.includes(org.id))
      .map((root) => ({
        id: root.id,
        name: root.name,
        orgIds: [root.id, ...this.orgNames.filter((org) => org.rootOrgId === root.id).map((org) => org.id)]
      }));

  listOrgTreeNames: TOrganizationsService["listOrgTreeNames"] = async (orgId) => {
    const rootOrgId = (await this.findRootOrgId(orgId)) ?? orgId;
    return this.orgNames.filter((org) => (org.rootOrgId ?? org.id) === rootOrgId);
  };

  listAllOrgNames: TOrganizationsService["listAllOrgNames"] = async () => [...this.orgNames];

  listRootOrganizations: TOrganizationsService["listRootOrganizations"] = async ({ search, limit, offset }) => {
    const term = search?.toLowerCase();
    const roots = this.orgNames
      .filter((org) => !org.rootOrgId)
      .map((org) => ({ id: org.id, name: org.name, slug: `org-${org.id}` }))
      .filter((org) => !term || org.name.toLowerCase().includes(term) || org.slug.includes(term))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { organizations: roots.slice(offset, offset + limit), totalCount: roots.length };
  };

  countBillableOrgActors: TOrganizationsService["countBillableOrgActors"] = async () => ({
    users: 0,
    identities: 0
  });

  getBillableIdentityOwnershipBreakdown: TOrganizationsService["getBillableIdentityOwnershipBreakdown"] =
    async () => [];

  // What listUserOrganizationsWithSubOrgs returns per user; tests set it.
  readonly userOrgTrees = new Map<string, TOrganizationWithSubOrgs[]>();

  getOrganization: TOrganizationsService["getOrganization"] = async () => {
    throw new Error("FakeOrganizationsService.getOrganization not configured");
  };

  listUserOrganizations: TOrganizationsService["listUserOrganizations"] = async () => [];

  isAdminOfAnyOrg: TOrganizationsService["isAdminOfAnyOrg"] = async (userId) =>
    (await this.listUserOrganizations(userId)).some(
      (organization) => organization.userRole === OrgMembershipRole.Admin
    );

  listUserOrganizationsWithSubOrgs: TOrganizationsService["listUserOrganizationsWithSubOrgs"] = async (userId) =>
    this.userOrgTrees.get(userId) ?? [];

  upgradePrivilegeSystem: TOrganizationsService["upgradePrivilegeSystem"] = async () => {
    throw new Error("FakeOrganizationsService.upgradePrivilegeSystem not configured");
  };

  findSubOrganization: TOrganizationsService["findSubOrganization"] = async () => null;

  findSubOrganizationBySlug: TOrganizationsService["findSubOrganizationBySlug"] = async () => null;

  // rootOrgId -> slug -> sub-org; slugs missing from it don't exist.
  readonly subOrgsBySlug = new Map<string, Map<string, TSubOrganization>>();

  findSubOrganizationInRootBySlug: TOrganizationsService["findSubOrganizationInRootBySlug"] = async ({
    rootOrgId,
    slug
  }) => this.subOrgsBySlug.get(rootOrgId)?.get(slug) ?? null;

  listSubOrganizations: TOrganizationsService["listSubOrganizations"] = async () => ({ subOrgs: [], totalCount: 0 });

  countSubOrganizations: TOrganizationsService["countSubOrganizations"] = async () => 0;

  renameSubOrganization: TOrganizationsService["renameSubOrganization"] = async () => {
    throw new Error("FakeOrganizationsService does not rename sub-organizations");
  };

  within = () => ({
    lockAndCountBillableOrgActors: async (orgId: string | null) => {
      if (orgId === null) return this.countBillableOrgActors(null);
      const rootOrgId = await this.findRootOrgId(orgId);
      return rootOrgId ? this.countBillableOrgActors(rootOrgId) : null;
    },
    createOrganization: async () => {
      throw new Error("FakeOrganizationsService does not create organizations");
    },
    createSubOrganization: async () => {
      throw new Error("FakeOrganizationsService does not create sub-organizations");
    },
    deleteOrganization: async () => {
      throw new Error("FakeOrganizationsService does not delete organizations");
    }
  });
}
