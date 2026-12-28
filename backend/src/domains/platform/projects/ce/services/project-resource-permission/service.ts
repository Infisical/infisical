import { AbilityTuple } from "@casl/ability";

import { ProjectMembershipRole, ProjectType, RESOURCE_SCOPE } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import type { TReadOptions } from "@app/domains/lib/data-access";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { ActorGrants, TActorGrantsService } from "@app/domains/platform/access-control/ce/module";
import type { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { delegatedOauthScopesOf } from "@app/lib/auth/principal";

import { ProjectResourcePermission, TResourceRoles } from "../../models/project-resource-permission";
import { TProjectPermissionService } from "../project-permission/service";

export type TResourceRef = { resourceType: string; resourceId: string };

export type TGetResourcePermissionInput<TSet extends AbilityTuple> = {
  actor: TActorContext;
  projectId: string;
  type: ProjectType;
  // Memberships on all of these count together (e.g. a folder, then an account in it). The last one is the resource
  // named in the "not a member" error.
  resources: TResourceRef[];
  roles: TResourceRoles<TSet>;
  // Replaces the default "not a member of this <resourceType>" refusal, for products whose users never see the type.
  notMemberMessage?: string;
};

export type TProjectResourcePermissionService = {
  // Project admins get the product's project-admin rules on top (or alone if they hold no role). Anyone else with no
  // role is refused. options.readFrom applies to the resource memberships only: project access and organization
  // membership are read as usual.
  getResourcePermission<TSet extends AbilityTuple>(
    input: TGetResourcePermissionInput<TSet>,
    options?: TReadOptions
  ): Promise<ProjectResourcePermission<TSet>>;
};

// Every product builds resource permissions here (PAM folders and accounts, cert apps, signers, access bundles), so
// delegated tokens, non-members and project admins get handled the same way everywhere.
export class ProjectResourcePermissionService implements TProjectResourcePermissionService {
  constructor(
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly actorGrantsService: TActorGrantsService
  ) {}

  async getResourcePermission<TSet extends AbilityTuple>(
    { actor, projectId, type, resources, roles, notMemberMessage }: TGetResourcePermissionInput<TSet>,
    options?: TReadOptions
  ): Promise<ProjectResourcePermission<TSet>> {
    const { principal } = actor;
    const holder = Actor.fromPrincipal(principal);
    const oauthScopes = delegatedOauthScopesOf(principal);
    if (oauthScopes && !roles.oauthScopeRules) return ProjectResourcePermission.none<TSet>();

    const access = await this.projectPermissionService.findProjectAccess({ actor, projectId, type });
    // Non-members can still hold a role on a resource, but they must be in the org.
    if (!access) await this.orgPermissionService.getOrgPermission({ actor });
    // Matched by slug, so a custom role slugged admin counts too (the folder-grant skip only counts built-in admin).
    const isProjectAdmin = Boolean(access?.grants.hasActiveRole(ProjectMembershipRole.Admin));

    const grantsPerResource = await Promise.all(
      resources.map(({ resourceType, resourceId }) =>
        this.actorGrantsService.getActorGrants(
          {
            actor: holder,
            scope: { scope: RESOURCE_SCOPE, orgId: actor.org.id, projectId, resourceType, resourceId }
          },
          options
        )
      )
    );
    const grants = grantsPerResource.reduce((all, next) => all.merge(next), ActorGrants.empty());

    // A membership row whose roles have all expired, or that only holds NoAccess, is not project membership: the
    // actor is treated like a non-member, so products that require membership (PKI) refuse its resource grants.
    const hasActiveProjectRole = Boolean(
      access?.grants.distinctActiveRoleGrants({ grantsNothing: [ProjectMembershipRole.NoAccess] }).length
    );
    const project = hasActiveProjectRole ? (access?.project ?? null) : null;
    if (grants.hasMembership)
      return ProjectResourcePermission.fromGrants<TSet>({ grants, roles, isProjectAdmin, project, oauthScopes });
    if (isProjectAdmin && project)
      return ProjectResourcePermission.implicitAdmin<TSet>({ roles, project, oauthScopes });
    if (project && roles.projectMemberRules)
      return ProjectResourcePermission.implicitMember<TSet>({ roles, project, oauthScopes });
    const last = resources[resources.length - 1];
    throw new PermissionDeniedError({
      message: notMemberMessage ?? `You are not a member of this ${last?.resourceType ?? "resource"}.`
    });
  }
}
