import { AccessScope, TAdditionalPrivileges } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import {
  ActorRef,
  Privilege,
  TMembershipService,
  TPrivilegeApprovalStatus,
  TPrivilegeService
} from "@app/domains/platform/access-control/ce/module";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import type { TProjectFolderGrantPermissions } from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";

import { TProjectPrivilegeLookupStore } from "../dependencies";
import { memberActorContext, TPrivilegeTarget } from "./member-actor-context";
import { assertPrivilegeWithinBounds } from "./privilege-bounds";

// How the API returns a privilege: the stored row with its rules unpacked.
export type TPrivilegeView = Omit<TAdditionalPrivileges, "permissions"> & {
  permissions: ReturnType<Privilege["unpackedRules"]>;
};

export type TPrivilegeTemporary =
  | { isTemporary: false }
  | { isTemporary: true; temporaryRange: string; temporaryAccessStartTime: string };

type TTargetInput = { actor: TActorContext; projectId: string; target: TPrivilegeTarget };

export type TCreateProjectPrivilegeInput = TTargetInput & {
  name: string;
  permissions: unknown;
  temporary: TPrivilegeTemporary;
};

export type TUpdateProjectPrivilegeInput = TTargetInput & {
  privilegeId: string;
  changes: {
    name?: string;
    permissions?: unknown;
    isTemporary?: boolean;
    temporaryRange?: string;
    temporaryAccessStartTime?: string;
  };
};

export type TProjectPrivilegeService = {
  createPrivilege(input: TCreateProjectPrivilegeInput): Promise<TPrivilegeView>;
  updatePrivilege(input: TUpdateProjectPrivilegeInput): Promise<TPrivilegeView>;
  deletePrivilege(input: TTargetInput & { privilegeId: string }): Promise<TPrivilegeView>;
  getPrivilege(input: TTargetInput & { privilegeId: string }): Promise<TPrivilegeView>;
  getPrivilegeByName(input: TTargetInput & { name: string }): Promise<TPrivilegeView>;
  listPrivileges(input: TTargetInput): Promise<TPrivilegeView[]>;
  listPrivilegesWithApprovalStatus(input: TTargetInput): Promise<(TPrivilegeView & TPrivilegeApprovalStatus)[]>;
  // What older routes name a privilege, project or member by. No permission check: the call that follows makes it.
  findProjectIdBySlug(input: { orgId: string; slug: string }): Promise<string>;
  findPrivilegeById(privilegeId: string): Promise<TPrivilegeView>;
  findPrivilegeByName(input: { projectId: string; name: string }): Promise<TPrivilegeView>;
  findUserProjectMembership(input: {
    orgId: string;
    membershipId: string;
  }): Promise<{ userId: string; projectId: string }>;
  isLinkedToAccessApproval(privilegeId: string): Promise<boolean>;
};

const toView = (privilege: Privilege): TPrivilegeView => ({
  ...privilege.toJSON(),
  permissions: privilege.unpackedRules()
});

const actorRefOf = (target: TPrivilegeTarget) =>
  target.type === ActorType.USER ? ActorRef.user(target.id) : ActorRef.identity(target.id);

const editOf = (target: TPrivilegeTarget) =>
  target.type === ActorType.USER
    ? ({ action: ProjectPermissionMemberActions.Edit, subject: ProjectPermissionSub.Member } as const)
    : ({ action: ProjectPermissionIdentityActions.Edit, subject: ProjectPermissionSub.Identity } as const);

const readOf = (target: TPrivilegeTarget) =>
  target.type === ActorType.USER
    ? ({ action: ProjectPermissionMemberActions.Read, subject: ProjectPermissionSub.Member } as const)
    : ({ action: ProjectPermissionIdentityActions.Read, subject: ProjectPermissionSub.Identity } as const);

const noMembership = () => new RuleViolationError({ message: "Actor doesn't have membership" });

// Additional privileges of a project's users and identities: who may give, change, see and take them. Access Control
// stores them. Only on projects that still allow them (isLegacyAdditionalPrivilegesEnabled); others use roles and
// folder access.
export class ProjectPrivilegeService implements TProjectPrivilegeService {
  constructor(
    private readonly folderGrantPermissions: TProjectFolderGrantPermissions,
    private readonly actorContextService: Pick<TActorContextService, "forPrincipal" | "forSession">,
    private readonly membershipService: Pick<TMembershipService, "hasDirectMembershipInProject" | "getMemberById">,
    private readonly privilegeService: TPrivilegeService,
    private readonly lookupStore: TProjectPrivilegeLookupStore
  ) {}

  async createPrivilege({
    actor,
    projectId,
    target,
    name,
    permissions,
    temporary
  }: TCreateProjectPrivilegeInput): Promise<TPrivilegeView> {
    const permission = await this.folderGrantPermissions.getProjectPermissionWithFolderGrants({ actor, projectId });
    permission.assert(editOf(target));

    const project = await this.lookupStore.findProject(projectId);
    if (!project) throw new EntityNotFoundError({ message: `Project with ID '${projectId}' not found` });
    if (!project.allowsAdditionalPrivileges) {
      throw new RuleViolationError({
        message: `Additional privileges are not available for project '${project.name}'. Use project roles or folder access controls instead.`
      });
    }

    await this.assertCanGrant({
      actor,
      projectId,
      target,
      actorPermission: permission,
      rules: async () => permissions,
      message: "Failed to create additional privileges"
    });

    const privilege = await this.privilegeService.createPrivilege({
      projectId,
      actor: actorRefOf(target),
      name,
      rules: permissions,
      ...temporary
    });
    return toView(privilege);
  }

  async updatePrivilege({
    actor,
    projectId,
    target,
    privilegeId,
    changes
  }: TUpdateProjectPrivilegeInput): Promise<TPrivilegeView> {
    const permission = await this.folderGrantPermissions.getProjectPermissionWithFolderGrants({ actor, projectId });
    permission.assert(editOf(target));

    await this.assertCanGrant({
      actor,
      projectId,
      target,
      actorPermission: permission,
      // Without new rules, the grant check runs against the ones the privilege already holds.
      rules: async () => {
        if (changes.permissions || !actor.org.shouldUseNewPrivilegeSystem) return changes.permissions;
        const existing = await this.privilegeService.getPrivilege({
          projectId,
          actor: actorRefOf(target),
          privilegeId
        });
        return existing.unpackedRules();
      },
      message: "Failed to update additional privileges"
    });

    const privilege = await this.privilegeService.changePrivilege({
      projectId,
      actor: actorRefOf(target),
      privilegeId,
      changes: {
        name: changes.name,
        rules: changes.permissions,
        isTemporary: changes.isTemporary,
        temporaryRange: changes.temporaryRange,
        temporaryAccessStartTime: changes.temporaryAccessStartTime
      }
    });
    return toView(privilege);
  }

  async deletePrivilege({
    actor,
    projectId,
    target,
    privilegeId
  }: TTargetInput & { privilegeId: string }): Promise<TPrivilegeView> {
    await this.assertMemberAccess({ actor, projectId, target, check: editOf(target) });
    return toView(await this.privilegeService.deletePrivilege({ projectId, actor: actorRefOf(target), privilegeId }));
  }

  async getPrivilege({
    actor,
    projectId,
    target,
    privilegeId
  }: TTargetInput & { privilegeId: string }): Promise<TPrivilegeView> {
    await this.assertMemberAccess({ actor, projectId, target, check: readOf(target) });
    return toView(await this.privilegeService.getPrivilege({ projectId, actor: actorRefOf(target), privilegeId }));
  }

  async getPrivilegeByName({
    actor,
    projectId,
    target,
    name
  }: TTargetInput & { name: string }): Promise<TPrivilegeView> {
    await this.assertMemberAccess({ actor, projectId, target, check: readOf(target) });
    return toView(await this.privilegeService.getPrivilegeByName({ projectId, actor: actorRefOf(target), name }));
  }

  async listPrivileges({ actor, projectId, target }: TTargetInput): Promise<TPrivilegeView[]> {
    await this.assertMemberAccess({ actor, projectId, target, check: readOf(target) });
    const privileges = await this.privilegeService.listPrivileges({ projectId, actor: actorRefOf(target) });
    return privileges.map(toView);
  }

  async listPrivilegesWithApprovalStatus({
    actor,
    projectId,
    target
  }: TTargetInput): Promise<(TPrivilegeView & TPrivilegeApprovalStatus)[]> {
    await this.assertMemberAccess({ actor, projectId, target, check: readOf(target) });
    const listed = await this.privilegeService.listPrivilegesWithApprovalStatus({
      projectId,
      actor: actorRefOf(target)
    });
    return listed.map(({ privilege, approval }) => ({ ...toView(privilege), ...approval }));
  }

  async findProjectIdBySlug({ orgId, slug }: { orgId: string; slug: string }): Promise<string> {
    const project = await this.lookupStore.findProjectBySlug({ orgId, slug });
    if (!project) throw new EntityNotFoundError({ message: `Project with slug ${slug} not found` });
    return project.id;
  }

  async findPrivilegeById(privilegeId: string): Promise<TPrivilegeView> {
    const privilege = await this.privilegeService.findPrivilegeById(privilegeId);
    if (!privilege) throw new EntityNotFoundError({ message: `Privilege with id ${privilegeId} not found` });
    return toView(privilege);
  }

  async findPrivilegeByName({ projectId, name }: { projectId: string; name: string }): Promise<TPrivilegeView> {
    const privilege = await this.privilegeService.findPrivilegeByNameInProject({ projectId, name });
    if (!privilege) throw new EntityNotFoundError({ message: `Privilege with name ${name} not found` });
    return toView(privilege);
  }

  async findUserProjectMembership({
    orgId,
    membershipId
  }: {
    orgId: string;
    membershipId: string;
  }): Promise<{ userId: string; projectId: string }> {
    const membership = await this.membershipService.getMemberById(membershipId);
    if (
      !membership ||
      membership.scope !== AccessScope.Project ||
      membership.orgId !== orgId ||
      membership.actor.type !== ActorType.USER
    ) {
      throw new EntityNotFoundError({ message: `Membership with id ${membershipId} not found` });
    }
    return { userId: membership.actor.id, projectId: membership.projectId as string };
  }

  isLinkedToAccessApproval(privilegeId: string): Promise<boolean> {
    return this.privilegeService.isLinkedToAccessApproval(privilegeId);
  }

  // Reading or taking a privilege needs the permission on the member kind and the target to be a project member.
  private async assertMemberAccess({
    actor,
    projectId,
    target,
    check
  }: TTargetInput & { check: ReturnType<typeof editOf> | ReturnType<typeof readOf> }) {
    const permission = await this.folderGrantPermissions.getProjectPermissionWithFolderGrants({ actor, projectId });
    permission.assert(check);
    // Any of the target's own rows carrying the project counts, a resource membership included, as it always has.
    const isMember = await this.membershipService.hasDirectMembershipInProject({
      orgId: actor.org.id,
      projectId,
      actor: actorRefOf(target)
    });
    if (!isMember) throw noMembership();
  }

  // Giving rules needs room above the target's own permission, and the target must be a direct project member.
  private async assertCanGrant({
    actor,
    projectId,
    target,
    actorPermission,
    rules,
    message
  }: TTargetInput & {
    actorPermission: Awaited<ReturnType<TProjectFolderGrantPermissions["getProjectPermissionWithFolderGrants"]>>;
    rules: () => Promise<unknown>;
    message: string;
  }) {
    const usesNewPrivilegeSystem = actor.org.shouldUseNewPrivilegeSystem;
    const targetActor = await memberActorContext(this.actorContextService, this.lookupStore, {
      requester: actor,
      target
    });
    const targetPermission = await this.folderGrantPermissions.getProjectPermissionWithFolderGrants({
      actor: targetActor,
      projectId
    });

    let targetIdentifier: string | undefined;
    if (usesNewPrivilegeSystem) {
      if (target.type === ActorType.USER) {
        const user = await requestMemoize(`${requestMemoKeys.userFindById(target.id)}:privilege-profile`, () =>
          this.lookupStore.findUser(target.id)
        );
        targetIdentifier = user?.email ?? undefined;
      } else {
        targetIdentifier = target.id;
      }
    }

    assertPrivilegeWithinBounds({
      targetType: target.type,
      rules: await rules(),
      actorPermission,
      targetPermission,
      usesNewPrivilegeSystem,
      targetIdentifier,
      message
    });

    const isDirectMember = targetPermission.memberships.some(
      (membership) => membership.actor.type === target.type && membership.actor.id === target.id
    );
    if (!isDirectMember) throw noMembership();
  }
}
