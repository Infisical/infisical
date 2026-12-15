import { AccessScope, OrganizationActionScope, OrgMembershipRole } from "@app/db/schemas";
import {
  Actor,
  ActorContextMemo,
  TActorContextBase,
  TActorRecord,
  TPrincipalActorKind
} from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import {
  Permission,
  RuleIdentity,
  TActorGrantsService,
  TRoleService
} from "@app/domains/platform/access-control/ce/module";

import { OrgLevel } from "../../models/org-level";
import { OrgPermission } from "../../models/org-permission";
import { OrgRoles } from "../../models/org-roles";
import { OrgPermissionSet } from "../../models/permissions/org-permission-set";

export type TGetOrgPermissionInput = {
  // Building a permission never reads the audit configuration, so a context built outside a request will do.
  actor: TActorContextBase;
  // Defaults to the actor's org; any other org gets refused.
  orgId?: string;
  // Rejects sub-orgs for parent-only ops and root orgs for child-only ones.
  scope?: OrganizationActionScope;
};

export type TOrgRolePermission = {
  permission: Permission<OrgPermissionSet>;
  // Only set for custom roles.
  role?: { id: string; name: string; slug: string; description?: string | null; permissions?: unknown };
};

export type TOrgPermissionService = {
  // Refuses another org, non-members, and the wrong org level.
  getOrgPermission(input: TGetOrgPermissionInput): Promise<OrgPermission>;
  // One permission per slug (built-ins as defined, custom ones from the org's roles). Throws on an unknown slug
  // unless ignoreUnresolvedRoles is set.
  getOrgPermissionByRoles(input: {
    orgId: string;
    roles: string[];
    ignoreUnresolvedRoles?: boolean;
  }): Promise<TOrgRolePermission[]>;
  // The roles a member or group already holds, for a privilege boundary's assertOutranks. A role deleted since it was
  // assigned is left out rather than refused.
  heldRolePermissions(orgId: string, roleSlugs: string[]): Promise<TOrgRolePermission[]>;
  // The requested roles that need a privilege boundary, for assertCanGrant: none when every role is no-access, which
  // grants nothing. Throws on an unknown slug.
  boundedRolePermissions(orgId: string, roles: { role: string }[]): Promise<TOrgRolePermission[]>;
  // One permission per active org role/privilege the actor holds. The name fills `{{identity.*}}` placeholders.
  getGrantPermissions(input: {
    actor: TActorRecord<TPrincipalActorKind> & { name: string };
    orgId: string;
  }): Promise<Permission<OrgPermissionSet>[]>;
  // Checked against the user's full root org roles.
  canBypassSso(input: { userId: string; rootOrgId: string }): Promise<boolean>;
};

export class OrgPermissionService implements TOrgPermissionService {
  constructor(
    private readonly actorGrantsService: TActorGrantsService,
    private readonly roleService: TRoleService,
    private readonly memo: ActorContextMemo<OrgPermission>
  ) {}

  async getOrgPermission({
    actor,
    orgId = actor.org.id,
    scope = OrganizationActionScope.Any
  }: TGetOrgPermissionInput): Promise<OrgPermission> {
    const { principal } = actor;
    const holder = Actor.fromPrincipal(principal);
    if (orgId !== actor.org.id) {
      throw new PermissionDeniedError({
        message: `Your token is scoped to organization with ID ${actor.org.id}, but this resource belongs to a different organization.`
      });
    }

    return this.memo.getOrCompute(actor, `${orgId}:${scope}`, async () => {
      const grants = await this.actorGrantsService.getActorGrants({
        actor: holder,
        scope: { scope: AccessScope.Organization, orgId }
      });
      if (!grants.hasMembership) {
        throw new PermissionDeniedError({
          message: `You are not a member of this organization with ID ${orgId}. Please assign this ${holder.type} to the organization with the appropriate permissions, then try again.`
        });
      }
      OrgLevel.of(actor.org).assertLevel(scope);
      return OrgPermission.fromGrants({
        grants,
        principal,
        usesNewPrivilegeSystem: actor.org.shouldUseNewPrivilegeSystem
      });
    });
  }

  async getOrgPermissionByRoles({
    orgId,
    roles,
    ignoreUnresolvedRoles = false
  }: {
    orgId: string;
    roles: string[];
    ignoreUnresolvedRoles?: boolean;
  }): Promise<TOrgRolePermission[]> {
    // "custom" is listed as built in so it resolves to no rules, not to a custom role with that slug.
    const resolved = await this.roleService.resolveRoles({
      owner: { orgId },
      slugs: roles,
      builtInSlugs: Object.values(OrgMembershipRole),
      ignoreUnresolvedRoles
    });
    return resolved.map(({ grant, role }) => ({
      permission: OrgPermission.forGrant({ grant }),
      ...(role && { role: role.toJSON() })
    }));
  }

  heldRolePermissions(orgId: string, roleSlugs: string[]): Promise<TOrgRolePermission[]> {
    return this.getOrgPermissionByRoles({ orgId, roles: roleSlugs, ignoreUnresolvedRoles: true });
  }

  async boundedRolePermissions(orgId: string, roles: { role: string }[]): Promise<TOrgRolePermission[]> {
    const bounded = OrgRoles.rolesNeedingBounds(roles);
    if (!bounded.length) return [];
    return this.getOrgPermissionByRoles({ orgId, roles: bounded.map(({ role }) => role) });
  }

  async getGrantPermissions({
    actor,
    orgId
  }: {
    actor: TActorRecord<TPrincipalActorKind> & { name: string };
    orgId: string;
  }): Promise<Permission<OrgPermissionSet>[]> {
    const grants = await this.actorGrantsService.getActorGrants({
      actor: Actor.restore({ type: actor.type, id: actor.id }),
      scope: { scope: AccessScope.Organization, orgId }
    });
    const identity = RuleIdentity.create({ id: actor.id, username: actor.name, metadata: grants.attributeMap() });
    return grants
      .distinctActiveGrants({ grantsNothing: [OrgMembershipRole.NoAccess] })
      .map((grant) => OrgPermission.forGrant({ grant, identity }));
  }

  async canBypassSso({ userId, rootOrgId }: { userId: string; rootOrgId: string }): Promise<boolean> {
    const grants = await this.actorGrantsService.getActorGrants({
      actor: Actor.user(userId),
      scope: { scope: AccessScope.Organization, orgId: rootOrgId }
    });
    if (!grants.hasMembership) return false;
    return OrgPermission.grantsSsoBypass(grants);
  }
}
