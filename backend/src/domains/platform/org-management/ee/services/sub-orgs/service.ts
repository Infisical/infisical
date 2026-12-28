import { AccessScope, OrganizationActionScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { Actor, TActorContext, TActorContextBase } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { PlanFeature, ResourceLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgLevel,
  OrgRoles,
  OrgPermissionSubjects,
  OrgPermissionSubOrgActions,
  TActorContextService,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { OrderByDirection } from "@app/lib/types";

import { SubOrganization, TSubOrganizationRecord } from "../../models/sub-organization";

export enum SubOrgOrderBy {
  Name = "name"
}

export type TListSubOrgsInput = {
  actor: TActorContext;
  filter: Partial<{
    limit: number;
    offset: number;
    search: string;
    orderBy: SubOrgOrderBy;
    orderDirection: OrderByDirection;
    // Only the sub-orgs the actor is a member of.
    isAccessible: boolean;
  }>;
};

export type TSubOrgService = {
  listSubOrgs(input: TListSubOrgsInput): Promise<{ organizations: TSubOrganizationRecord[]; totalCount: number }>;
  updateSubOrg(input: {
    actor: TActorContext;
    subOrgId: string;
    name?: string;
    slug?: string;
  }): Promise<TSubOrganizationRecord>;
  joinSubOrg(input: { actor: TActorContext; subOrgId: string }): Promise<TSubOrganizationRecord>;
  // Create and delete also touch other domains' rows, so the legacy caller owns them: it authorizes here, then creates
  // through within(tx) or deletes through org deletion.
  authorizeCreate(input: { actor: TActorContext; name: string; slug?: string }): Promise<SubOrganization>;
  authorizeDelete(input: { actor: TActorContext; subOrgId: string }): Promise<TSubOrganizationRecord>;
  within(tx: TTransaction): TSubOrgTransaction;
};

export type TSubOrgTransaction = {
  // Also makes the actor its admin.
  createSubOrg(input: { subOrg: SubOrganization; actor: TActorContext }): Promise<TSubOrganizationRecord>;
};

const notFound = () => new RuleViolationError({ message: "Sub-organization not found" });

const toSubOrgRecord = (row: {
  id: string;
  name: string;
  slug: string;
  rootOrgId?: string | null;
  parentOrgId?: string | null;
  createdAt: Date;
  updatedAt: Date;
}): TSubOrganizationRecord =>
  SubOrganization.restore({
    id: row.id,
    name: row.name,
    slug: row.slug,
    rootOrgId: row.rootOrgId as string,
    parentOrgId: row.parentOrgId as string,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }).toJSON();

const NO_PLAN_FLAGS = { customRoles: false, temporaryAccess: false };

// Sub-orgs are managed from the root org, so a request made inside a sub-org is checked against the root.
export class SubOrgService implements TSubOrgService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly actorContextService: TActorContextService<TActorContextBase>,
    private readonly licenseService: TLicenseService,
    private readonly membershipService: TMembershipService,
    // Sub-orgs are rows of `organizations`, so writes go through here.
    private readonly organizationsService: TOrganizationsService
  ) {}

  private async findSubOrg(rootOrgId: string, id: string) {
    const record = await this.organizationsService.findSubOrganization({ rootOrgId, id });
    return record ? SubOrganization.restore(record) : null;
  }

  private async findSubOrgBySlug(input: { parentOrgId: string; slug: string }) {
    const record = await this.organizationsService.findSubOrganizationBySlug(input);
    return record ? SubOrganization.restore(record) : null;
  }

  async listSubOrgs({ actor, filter }: TListSubOrgsInput) {
    await this.orgPermissionService.getOrgPermission({ actor: await this.rootOrgActor(actor) });
    const { subOrgs, totalCount } = await this.organizationsService.listSubOrganizations({
      rootOrgId: actor.org.rootOrgId,
      accessibleTo: filter.isAccessible ? { actorType: actor.principal.type, actorId: actor.principal.id } : undefined,
      search: filter.search,
      orderBy: filter.orderBy,
      orderDirection: filter.orderDirection,
      limit: filter.limit,
      offset: filter.offset
    });
    return { organizations: subOrgs, totalCount };
  }

  async updateSubOrg({
    actor,
    subOrgId,
    name,
    slug
  }: {
    actor: TActorContext;
    subOrgId: string;
    name?: string;
    slug?: string;
  }): Promise<TSubOrganizationRecord> {
    const subOrg = await this.findSubOrg(actor.org.rootOrgId, subOrgId);
    if (!subOrg) throw notFound();

    await this.assertAllowed(await this.rootOrgActor(actor), OrgPermissionSubOrgActions.Edit);

    const changes = subOrg.rename({ name, slug });
    if (changes.slug !== undefined) {
      subOrg.assertSlugFree(await this.findSubOrgBySlug({ parentOrgId: subOrg.parentOrgId, slug: changes.slug }));
    }
    if (!Object.keys(changes).length) return subOrg.toJSON();
    const renamed = await this.organizationsService.renameSubOrganization(subOrgId, changes);
    if (!renamed) throw notFound();
    return toSubOrgRecord(renamed.toJSON());
  }

  async joinSubOrg({ actor, subOrgId }: { actor: TActorContext; subOrgId: string }): Promise<TSubOrganizationRecord> {
    (await this.licenseService.getPlan(actor.org.rootOrgId)).assert(
      PlanFeature.SubOrganization,
      "Sub-organization feature is not available. Please upgrade your instance to Infisical's Enterprise plan."
    );
    const subOrg = await this.findSubOrg(actor.org.rootOrgId, subOrgId);
    if (!subOrg) throw notFound();

    await this.assertAllowed(await this.rootOrgActor(actor), OrgPermissionSubOrgActions.DirectAccess);

    const scope = { scope: AccessScope.Organization as const, orgId: subOrgId };
    if (await this.membershipService.getMember(scope, Actor.fromPrincipal(actor.principal))) {
      throw new RuleViolationError({ message: "You are already a member of this sub-organization" });
    }
    await this.membershipService.addMembers({
      scope,
      actors: [Actor.fromPrincipal(actor.principal)],
      roles: [{ role: OrgMembershipRole.Member, isTemporary: false }],
      status: OrgMembershipStatus.Accepted,
      ifAlreadyMember: "refuse",
      builtInRoles: OrgRoles.builtInSlugs,
      plan: NO_PLAN_FLAGS
    });
    return subOrg.toJSON();
  }

  async authorizeCreate({
    actor,
    name,
    slug
  }: {
    actor: TActorContext;
    name: string;
    slug?: string;
  }): Promise<SubOrganization> {
    await this.assertAllowed(actor, OrgPermissionSubOrgActions.Create);
    (await this.licenseService.getPlan(actor.org.rootOrgId)).assert(
      PlanFeature.SubOrganization,
      "Sub-organization creation failed. Please upgrade your instance to Infisical's Enterprise plan."
    );
    const limits = await this.licenseService.getResourceLimits(actor.org.rootOrgId);
    if (limits.max(ResourceLimit.SubOrgsPerOrg) !== null) {
      limits.assertWithin({
        limit: ResourceLimit.SubOrgsPerOrg,
        used: await this.organizationsService.countSubOrganizations(actor.org.rootOrgId),
        describe: (max) =>
          `Your organization already has the maximum of ${max} sub-organizations. Delete sub-organizations you no longer use before creating another.`
      });
    }
    const subOrg = SubOrganization.create({ name, slug, parent: actor.org });
    subOrg.assertSlugFree(await this.findSubOrgBySlug({ parentOrgId: subOrg.parentOrgId, slug: subOrg.slug }));
    return subOrg;
  }

  async authorizeDelete({ actor, subOrgId }: { actor: TActorContext; subOrgId: string }) {
    const subOrg = await this.findSubOrg(actor.org.rootOrgId, subOrgId);
    if (!subOrg) throw notFound();
    await this.assertAllowed(await this.rootOrgActor(actor), OrgPermissionSubOrgActions.Delete);
    return subOrg.toJSON();
  }

  within(tx: TTransaction): TSubOrgTransaction {
    return {
      createSubOrg: async ({ subOrg, actor }) => {
        const { id, name, slug, rootOrgId, parentOrgId } = subOrg.toJSON();
        const created = await this.organizationsService.within(tx).createSubOrganization({
          subOrg: { id, name, slug, rootOrgId, parentOrgId },
          creator: Actor.fromPrincipal(actor.principal)
        });
        return toSubOrgRecord(created.toJSON());
      }
    };
  }

  // A sub-org's plan is its root's, so the actor's audit configuration holds for the root too.
  private async rootOrgActor(actor: TActorContext): Promise<TActorContext> {
    if (!OrgLevel.of(actor.org).isSubOrg()) return actor;
    const root = await this.actorContextService.forPrincipal({
      principal: actor.principal,
      orgId: actor.org.rootOrgId
    });
    return { ...root, audit: actor.audit };
  }

  private async assertAllowed(checkedAs: TActorContext, action: OrgPermissionSubOrgActions) {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor: checkedAs,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action, subject: OrgPermissionSubjects.SubOrganization });
  }
}
