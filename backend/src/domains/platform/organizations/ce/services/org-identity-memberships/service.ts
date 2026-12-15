import { OrganizationActionScope } from "@app/db/schemas";
import { Actor, TActorContext, TActorContextBase } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";
import { Membership, TMembershipService, TRoleInput } from "@app/domains/platform/access-control/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";

import { OrgLevel } from "../../models/org-level";
import { OrgRoles } from "../../models/org-roles";
import {
  ORG_MEMBER_PERMISSIONS,
  OrgMemberKind,
  OrgPermissionSubjects,
  OrgPermissionSubOrgActions
} from "../../models/permissions/org-permission-set";
import { TActorContextService } from "../actor-context/service";
import {
  orgMemberWrites,
  orgPlanFlags,
  orgScopeOf,
  TActorCheck,
  TOrgMemberAddition,
  TOrgMemberChange,
  TOrgMemberWrites
} from "../helpers/org-members";
import { TOrgPermissionService } from "../org-permission/service";

export type TAuthorizeIdentityAddInput = {
  actor: TActorContext;
  identityId: string;
  roles: TRoleInput[];
  assertIdentity: TActorCheck;
};

export type TAuthorizeIdentityUpdateInput = {
  actor: TActorContext;
  identityId: string;
  roles: TRoleInput[];
  isActive?: boolean;
  assertIdentity: TActorCheck;
  // Undefined when the identity doesn't exist; the later checks refuse it then.
  findIdentityOrgId: () => Promise<string | undefined>;
};

export type TAuthorizeIdentityRemovalInput = {
  actor: TActorContext;
  identityId: string;
  assertIdentity: TActorCheck;
};

export type TAssertCanManageIdentityInput = {
  actor: TActorContext;
  identityOrgId: string;
};

// Who may change an org's machine identity members, the privilege boundary and the org's rules. These only decide:
// the caller owns the tx (identity revocation markers) and applies via within(tx).
export type TOrgIdentityMembershipService = {
  authorizeIdentityAdd(input: TAuthorizeIdentityAddInput): Promise<TOrgMemberAddition>;
  authorizeIdentityUpdate(input: TAuthorizeIdentityUpdateInput): Promise<TOrgMemberChange>;
  authorizeIdentityRemoval(input: TAuthorizeIdentityRemovalInput): Promise<{ membershipId: string }>;
  // A root identity linked into a sub-org is changed or unlinked only with link-identity on the actor's root org role.
  assertCanManageIdentity(input: TAssertCanManageIdentityInput): Promise<void>;
  within(tx: TTransaction): TOrgMemberWrites;
};

export class OrgIdentityMembershipService implements TOrgIdentityMembershipService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly actorContextService: TActorContextService<TActorContextBase>,
    private readonly licenseService: TLicenseService,
    private readonly membershipService: TMembershipService
  ) {}

  async authorizeIdentityAdd({
    actor,
    identityId,
    roles,
    assertIdentity
  }: TAuthorizeIdentityAddInput): Promise<TOrgMemberAddition> {
    const identity = Actor.identity(identityId);
    Membership.assertValidRoles(identity, roles);

    const { subject, create, grantPrivileges } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.Identity];
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      scope: OrganizationActionScope.ChildOrganization
    });
    permission.assert({ action: create, subject });
    await this.assertCanLinkRootIdentities(actor);
    await assertIdentity();
    const requested = await this.orgPermissionService.boundedRolePermissions(actor.org.id, roles);
    permission.assertCanGrant({
      actions: grantPrivileges,
      subject,
      roles: requested,
      message: "Failed to update identity org membership"
    });

    const customRoleIds = await this.membershipService.resolveRoles({
      scope: orgScopeOf(actor),
      actor: identity,
      roles,
      builtInRoles: OrgRoles.builtInSlugs,
      plan: await orgPlanFlags(this.licenseService, actor.org.id, roles)
    });
    return { orgId: actor.org.id, actor: identity, roles, customRoleIds };
  }

  async authorizeIdentityUpdate({
    actor,
    identityId,
    roles,
    isActive,
    assertIdentity,
    findIdentityOrgId
  }: TAuthorizeIdentityUpdateInput): Promise<TOrgMemberChange> {
    const identity = Actor.identity(identityId);
    const { subject, edit, grantPrivileges } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.Identity];
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: edit, subject });
    const identityOrgId = await findIdentityOrgId();
    if (identityOrgId) await this.assertCanManageIdentity({ actor, identityOrgId });

    const requested = await this.orgPermissionService.boundedRolePermissions(actor.org.id, roles);
    const current = await this.membershipService.getMember(orgScopeOf(actor), identity);
    const held = await this.orgPermissionService.heldRolePermissions(
      actor.org.id,
      current ? current.boundedRoleSlugs() : []
    );
    permission.assertOutranks({
      actions: grantPrivileges,
      subject,
      held,
      message: "Failed to change the roles of a more privileged identity"
    });
    permission.assertCanGrant({
      actions: grantPrivileges,
      subject,
      roles: requested,
      message: "Failed to update identity org membership"
    });
    await assertIdentity();

    // Clients rely on this refusal order: plan, then the role rules, then whether the identity is a member.
    const plan = await orgPlanFlags(this.licenseService, actor.org.id, roles);
    Membership.assertPlanAllowsRoles(identity, roles, OrgRoles.builtInSlugs, plan);
    Membership.assertValidRoles(identity, roles);
    if (!current) throw new RuleViolationError({ message: "Identity doesn't have membership" });

    const customRoleIds = await this.membershipService.resolveRoles({
      scope: orgScopeOf(actor),
      actor: identity,
      roles,
      builtInRoles: OrgRoles.builtInSlugs,
      plan
    });
    return {
      orgId: actor.org.id,
      membershipId: current.id,
      actor: identity,
      roles: { roles, customRoleIds },
      isActive,
      mustRetainAdmin: false
    };
  }

  async authorizeIdentityRemoval({
    actor,
    identityId,
    assertIdentity
  }: TAuthorizeIdentityRemovalInput): Promise<{ membershipId: string }> {
    const identity = Actor.identity(identityId);
    const { subject, delete: remove } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.Identity];
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      scope: OrganizationActionScope.ChildOrganization
    });
    permission.assert({ action: remove, subject });
    await this.assertCanLinkRootIdentities(actor);
    await assertIdentity();

    const current = await this.membershipService.getMember(orgScopeOf(actor), identity);
    const held = await this.orgPermissionService.heldRolePermissions(
      actor.org.id,
      current ? current.boundedRoleSlugs() : []
    );
    permission.assertOutranks({
      actions: remove,
      subject,
      held,
      message: "Failed to remove a more privileged identity from the organization"
    });

    if (!current) throw new EntityNotFoundError({ message: "Identity doesn't have membership" });
    if (identityId === actor.principal.id) {
      throw new RuleViolationError({ message: "You can't delete your own membership" });
    }
    return { membershipId: current.id };
  }

  async assertCanManageIdentity({ actor, identityOrgId }: TAssertCanManageIdentityInput): Promise<void> {
    if (OrgLevel.of(actor.org).isLinkedFromRoot({ orgId: identityOrgId })) {
      await this.assertCanLinkRootIdentities(actor);
    }
  }

  within(tx: TTransaction): TOrgMemberWrites {
    return orgMemberWrites(this.membershipService.within(tx));
  }

  // Linked identities live in the root org, so the actor's root org permission decides.
  private async assertCanLinkRootIdentities(actor: TActorContext) {
    // A sub-org's plan is its root's, so the actor's audit configuration holds for the root too.
    const rootActor: TActorContext = {
      ...(await this.actorContextService.forPrincipal({ principal: actor.principal, orgId: actor.org.rootOrgId })),
      audit: actor.audit
    };
    const rootPermission = await this.orgPermissionService.getOrgPermission({ actor: rootActor });
    rootPermission.assert({
      action: OrgPermissionSubOrgActions.LinkIdentity,
      subject: OrgPermissionSubjects.SubOrganization
    });
  }
}
