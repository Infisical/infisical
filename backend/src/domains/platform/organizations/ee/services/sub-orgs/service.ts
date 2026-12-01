import { AccessScope, OrganizationActionScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { TActorContext, TActorContextBase } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";
import { Actor, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgRoles,
  OrgPermissionSubjects,
  OrgPermissionSubOrgActions,
  TActorContextService,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { OrderByDirection } from "@app/lib/types";

import { SubOrganization, TNewSubOrganization, TSubOrganizationRecord } from "../../models/sub-organization";
import { TSubOrgStore } from "../dependencies";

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
  // Makes the actor a member of the sub-org.
  joinSubOrg(input: { actor: TActorContext; subOrgId: string }): Promise<TSubOrganizationRecord>;
  // Creating and deleting a sub-org also bootstrap and tear down other domains' rows, which the caller still owns: it
  // authorizes here, then creates through within(tx) in its transaction or deletes through org deletion.
  authorizeCreate(input: { actor: TActorContext; name: string; slug?: string }): Promise<TNewSubOrganization>;
  authorizeDelete(input: { actor: TActorContext; subOrgId: string }): Promise<TSubOrganizationRecord>;
  within(tx: TTransaction): TSubOrgTransaction;
};

export type TSubOrgTransaction = {
  // Stores the sub-org and makes the actor its admin.
  createSubOrg(input: { subOrg: TNewSubOrganization; actor: TActorContext }): Promise<TSubOrganizationRecord>;
};

const notFound = () => new RuleViolationError({ message: "Sub-organization not found" });

const actorRefOf = (actor: TActorContext) =>
  actor.principal.type === ActorType.IDENTITY ? Actor.identity(actor.principal.id) : Actor.user(actor.principal.id);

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

// Sub-orgs of a root org: who may create, change, enter and delete them, and the slug rules. Sub-orgs are managed from
// the root org, so a request made inside a sub-org is checked there.
export class SubOrgService implements TSubOrgService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly actorContextService: TActorContextService<TActorContextBase>,
    private readonly licenseService: TLicenseService,
    private readonly membershipService: TMembershipService,
    private readonly subOrgStore: TSubOrgStore,
    // Writes sub-org rows: they are rows of `organizations`.
    private readonly organizationsService: Pick<TOrganizationsService, "renameSubOrganization" | "within">
  ) {}

  async listSubOrgs({ actor, filter }: TListSubOrgsInput) {
    await this.orgPermissionService.getOrgPermission({ actor: await this.rootOrgActor(actor) });
    const { subOrgs, totalCount } = await this.subOrgStore.list({
      rootOrgId: actor.org.rootOrgId,
      accessibleTo: filter.isAccessible ? { actorType: actor.principal.type, actorId: actor.principal.id } : undefined,
      search: filter.search,
      orderBy: filter.orderBy,
      orderDirection: filter.orderDirection,
      limit: filter.limit,
      offset: filter.offset
    });
    return { organizations: subOrgs.map((subOrg) => subOrg.toJSON()), totalCount };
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
    const subOrg = await this.subOrgStore.findInRoot({ rootOrgId: actor.org.rootOrgId, id: subOrgId });
    if (!subOrg) throw notFound();

    await this.assertAllowed(await this.rootOrgActor(actor), OrgPermissionSubOrgActions.Edit);

    const changes = SubOrganization.renameChanges({ name, slug });
    if (changes.slug !== undefined) {
      const holder = await this.subOrgStore.findByParentAndSlug({
        parentOrgId: subOrg.parentOrgId,
        slug: changes.slug
      });
      if (holder && holder.id !== subOrgId) throw SubOrganization.slugTaken(changes.slug);
    }
    if (!Object.keys(changes).length) return subOrg.toJSON();
    const renamed = await this.organizationsService.renameSubOrganization(subOrgId, changes);
    if (!renamed) throw notFound();
    return toSubOrgRecord(renamed);
  }

  async joinSubOrg({ actor, subOrgId }: { actor: TActorContext; subOrgId: string }): Promise<TSubOrganizationRecord> {
    await this.assertPlanAllowsSubOrgs(
      actor,
      "Sub-organization feature is not available. Please upgrade your instance to Infisical's Enterprise plan."
    );
    const subOrg = await this.subOrgStore.findInRoot({ rootOrgId: actor.org.rootOrgId, id: subOrgId });
    if (!subOrg) throw notFound();

    await this.assertAllowed(await this.rootOrgActor(actor), OrgPermissionSubOrgActions.DirectAccess);

    const scope = { scope: AccessScope.Organization as const, orgId: subOrgId };
    if (await this.membershipService.getMember(scope, actorRefOf(actor))) {
      throw new RuleViolationError({ message: "You are already a member of this sub-organization" });
    }
    await this.membershipService.addMembers({
      scope,
      actors: [actorRefOf(actor)],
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
  }): Promise<TNewSubOrganization> {
    await this.assertAllowed(actor, OrgPermissionSubOrgActions.Create);
    await this.assertPlanAllowsSubOrgs(
      actor,
      "Sub-organization creation failed. Please upgrade your instance to Infisical's Enterprise plan."
    );
    const subOrg = SubOrganization.plan({ name, slug, rootOrgId: actor.org.rootOrgId, parentOrgId: actor.org.id });
    if (await this.subOrgStore.findByParentAndSlug({ parentOrgId: actor.org.id, slug: subOrg.slug })) {
      throw SubOrganization.slugTaken(subOrg.slug);
    }
    return subOrg;
  }

  async authorizeDelete({ actor, subOrgId }: { actor: TActorContext; subOrgId: string }) {
    const subOrg = await this.subOrgStore.findInRoot({ rootOrgId: actor.org.rootOrgId, id: subOrgId });
    if (!subOrg) throw notFound();
    await this.assertAllowed(await this.rootOrgActor(actor), OrgPermissionSubOrgActions.Delete);
    return subOrg.toJSON();
  }

  within(tx: TTransaction): TSubOrgTransaction {
    return {
      createSubOrg: async ({ subOrg, actor }) => {
        const created = await this.organizationsService
          .within(tx)
          .createSubOrganization({ subOrg, creator: actorRefOf(actor) });
        return toSubOrgRecord(created);
      }
    };
  }

  // A sub-org's plan is its root's, so the actor's audit configuration holds for the root too.
  private async rootOrgActor(actor: TActorContext): Promise<TActorContext> {
    if (actor.org.id === actor.org.rootOrgId) return actor;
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

  private async assertPlanAllowsSubOrgs(actor: TActorContext, refusal: string) {
    const plan = await this.licenseService.getPlan(actor.org.rootOrgId);
    if (!plan.has(PlanFeature.SubOrganization)) throw new RuleViolationError({ message: refusal });
  }
}
