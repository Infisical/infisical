import { AccessScope, TAdditionalPrivileges } from "@app/db/schemas";
import {
  Actor,
  type TActorContext,
  type TActorContextBase,
  type TPrincipalActor
} from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import {
  Privilege,
  TMembershipService,
  TPrivilegeApprovalStatus,
  TPrivilegeCountCap,
  TPrivilegeService
} from "@app/domains/platform/access-control/ce/module";
import { ResourceLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import type {
  ProjectPermission,
  TProjectPermissionService,
  TProjectsService
} from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { TPrivilegeIdentityReader, TProjectPrivilegeLookupStore } from "../dependencies";
import { memberActorContext } from "./member-actor-context";

// Stored row with its rules unpacked.
export type TPrivilegeView = Omit<TAdditionalPrivileges, "permissions"> & {
  permissions: ReturnType<Privilege["unpackedRules"]>;
};

export type TPrivilegeTemporary =
  | { isTemporary: false }
  | { isTemporary: true; temporaryRange: string; temporaryAccessStartTime: string };

type TTargetInput = { actor: TActorContext; projectId: string; target: TPrincipalActor };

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

export type TUserPrivilegeView = TPrivilegeView & { userId: string; projectId: string };

export type TProjectPrivilegeService = {
  createPrivilege(input: TCreateProjectPrivilegeInput): Promise<TPrivilegeView>;
  updatePrivilege(input: TUpdateProjectPrivilegeInput): Promise<TPrivilegeView>;
  deletePrivilege(input: TTargetInput & { privilegeId: string }): Promise<TPrivilegeView>;
  getPrivilege(input: TTargetInput & { privilegeId: string }): Promise<TPrivilegeView>;
  getPrivilegeByName(input: TTargetInput & { name: string }): Promise<TPrivilegeView>;
  listPrivileges(input: TTargetInput): Promise<TPrivilegeView[]>;
  listPrivilegesWithApprovalStatus(input: TTargetInput): Promise<(TPrivilegeView & TPrivilegeApprovalStatus)[]>;
  // Lookups for older routes. No permission check here: the call that follows does it.
  findProjectIdBySlug(input: { orgId: string; slug: string }): Promise<string>;
  findPrivilegeById(privilegeId: string): Promise<TPrivilegeView>;
  findPrivilegeByName(input: { projectId: string; name: string }): Promise<TPrivilegeView>;
  findUserProjectMembership(input: {
    orgId: string;
    membershipId: string;
  }): Promise<{ userId: string; projectId: string }>;
  // By id alone, for the user routes that name no project. A privilege an access approval request created or
  // granted is refused before the actor's permission is checked: clients rely on that order.
  updateUserPrivilege(input: {
    actor: TActorContext;
    privilegeId: string;
    changes: TUpdateProjectPrivilegeInput["changes"];
  }): Promise<TUserPrivilegeView>;
  deleteUserPrivilege(input: { actor: TActorContext; privilegeId: string }): Promise<TUserPrivilegeView>;
  getUserPrivilege(input: { actor: TActorContext; privilegeId: string }): Promise<TUserPrivilegeView>;
};

const toView = (privilege: Privilege): TPrivilegeView => ({
  ...privilege.toJSON(),
  permissions: privilege.unpackedRules()
});

const editOf = (target: TPrincipalActor) =>
  target.type === ActorType.USER
    ? ({ action: ProjectPermissionMemberActions.Edit, subject: ProjectPermissionSub.Member } as const)
    : ({ action: ProjectPermissionIdentityActions.Edit, subject: ProjectPermissionSub.Identity } as const);

const readOf = (target: TPrincipalActor) =>
  target.type === ActorType.USER
    ? ({ action: ProjectPermissionMemberActions.Read, subject: ProjectPermissionSub.Member } as const)
    : ({ action: ProjectPermissionIdentityActions.Read, subject: ProjectPermissionSub.Identity } as const);

const noMembership = () => new RuleViolationError({ message: "Actor doesn't have membership" });

// Access Control stores them. Only for projects with isLegacyAdditionalPrivilegesEnabled; others use roles and folders.
export class ProjectPrivilegeService implements TProjectPrivilegeService {
  constructor(
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly projectsService: TProjectsService,
    private readonly actorContextService: TActorContextService<TActorContextBase>,
    private readonly membershipService: TMembershipService,
    private readonly privilegeService: TPrivilegeService,
    private readonly projectPrivilegeLookupStore: TProjectPrivilegeLookupStore,
    private readonly identityReader: TPrivilegeIdentityReader,
    // Folder grants count in the privilege boundary, for the actor and the target alike.
    private readonly secretsPermissionService: TSecretsPermissionService,
    private readonly licenseService: TLicenseService
  ) {}

  async createPrivilege({
    actor,
    projectId,
    target,
    name,
    permissions,
    temporary
  }: TCreateProjectPrivilegeInput): Promise<TPrivilegeView> {
    const permission = await this.secretsPermissionService.getProjectPermissionWithFolderGrants({ actor, projectId });
    permission.assert(editOf(target));

    const project = await this.projectsService.findProject(projectId);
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
      actor: target,
      name,
      rules: permissions,
      ...temporary,
      countCap: await this.privilegeCountCap(actor, target, "creating another")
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
    const permission = await this.secretsPermissionService.getProjectPermissionWithFolderGrants({ actor, projectId });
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
          actor: target,
          privilegeId
        });
        return existing.unpackedRules();
      },
      message: "Failed to update additional privileges"
    });

    const privilege = await this.privilegeService.changePrivilege({
      projectId,
      actor: target,
      privilegeId,
      changes: {
        name: changes.name,
        rules: changes.permissions,
        isTemporary: changes.isTemporary,
        temporaryRange: changes.temporaryRange,
        temporaryAccessStartTime: changes.temporaryAccessStartTime
      },
      countCap: await this.privilegeCountCap(actor, target, "extending this expired one")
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
    return toView(await this.privilegeService.deletePrivilege({ projectId, actor: target, privilegeId }));
  }

  async getPrivilege({
    actor,
    projectId,
    target,
    privilegeId
  }: TTargetInput & { privilegeId: string }): Promise<TPrivilegeView> {
    await this.assertMemberAccess({ actor, projectId, target, check: readOf(target) });
    return toView(await this.privilegeService.getPrivilege({ projectId, actor: target, privilegeId }));
  }

  async getPrivilegeByName({
    actor,
    projectId,
    target,
    name
  }: TTargetInput & { name: string }): Promise<TPrivilegeView> {
    await this.assertMemberAccess({ actor, projectId, target, check: readOf(target) });
    return toView(await this.privilegeService.getPrivilegeByName({ projectId, actor: target, name }));
  }

  async listPrivileges({ actor, projectId, target }: TTargetInput): Promise<TPrivilegeView[]> {
    await this.assertMemberAccess({ actor, projectId, target, check: readOf(target) });
    const privileges = await this.privilegeService.listPrivileges({ projectId, actor: target });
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
      actor: target
    });
    return listed.map(({ privilege, approval }) => ({ ...toView(privilege), ...approval }));
  }

  async findProjectIdBySlug({ orgId, slug }: { orgId: string; slug: string }): Promise<string> {
    const project = await this.projectsService.getProjectBySlug({ orgId, slug });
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

  async updateUserPrivilege({
    actor,
    privilegeId,
    changes
  }: {
    actor: TActorContext;
    privilegeId: string;
    changes: TUpdateProjectPrivilegeInput["changes"];
  }): Promise<TUserPrivilegeView> {
    const existing = await this.findUserPrivilege(privilegeId);
    if (existing.grantId) {
      throw new RuleViolationError({
        message: "Cannot update a privilege that was granted through an access approval request"
      });
    }
    if (await this.privilegeService.isLinkedToAccessApproval(privilegeId)) {
      throw new RuleViolationError({
        message: "Cannot update a privilege that was created from an access approval request"
      });
    }
    const { userId, projectId } = existing;
    const privilege = await this.updatePrivilege({
      actor,
      projectId,
      target: Actor.user(userId),
      privilegeId,
      changes
    });
    return { ...privilege, userId, projectId };
  }

  async deleteUserPrivilege({
    actor,
    privilegeId
  }: {
    actor: TActorContext;
    privilegeId: string;
  }): Promise<TUserPrivilegeView> {
    const { userId, projectId } = await this.findUserPrivilege(privilegeId);
    if (await this.privilegeService.isLinkedToAccessApproval(privilegeId)) {
      throw new RuleViolationError({
        message: "Cannot delete a privilege that was created from an access approval request"
      });
    }
    const privilege = await this.deletePrivilege({ actor, projectId, target: Actor.user(userId), privilegeId });
    return { ...privilege, userId, projectId };
  }

  async getUserPrivilege({
    actor,
    privilegeId
  }: {
    actor: TActorContext;
    privilegeId: string;
  }): Promise<TUserPrivilegeView> {
    const { userId, projectId } = await this.findUserPrivilege(privilegeId);
    const privilege = await this.getPrivilege({ actor, projectId, target: Actor.user(userId), privilegeId });
    return { ...privilege, userId, projectId };
  }

  private async privilegeCountCap(
    actor: TActorContext,
    target: TPrincipalActor,
    action: string
  ): Promise<TPrivilegeCountCap | undefined> {
    const limits = await this.licenseService.getResourceLimits(actor.org.id);
    if (limits.max(ResourceLimit.PrivilegesPerMembership) === null) return undefined;
    return {
      assertWithin: (used) =>
        limits.assertWithin({
          limit: ResourceLimit.PrivilegesPerMembership,
          used,
          describe: (max) =>
            `This ${target.type === ActorType.USER ? "user" : "identity"} already has the maximum of ${max} additional privileges in this project. Delete privileges they no longer need before ${action}.`
        })
    };
  }

  private async findUserPrivilege(privilegeId: string) {
    const privilege = await this.findPrivilegeById(privilegeId);
    if (!privilege.actorUserId) {
      throw new EntityNotFoundError({ message: `Privilege with id ${privilegeId} not found` });
    }
    return { grantId: privilege.grantId, userId: privilege.actorUserId, projectId: privilege.projectId as string };
  }

  // Needs the permission on the member kind, and the target must be a project member.
  private async assertMemberAccess({
    actor,
    projectId,
    target,
    check
  }: TTargetInput & { check: ReturnType<typeof editOf> | ReturnType<typeof readOf> }) {
    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
    permission.assert(check);
    // Any of the target's own rows carrying the project counts, a resource membership included.
    const isMember = await this.membershipService.hasDirectMembershipInProject({
      orgId: actor.org.id,
      projectId,
      actor: target
    });
    if (!isMember) throw noMembership();
  }

  // Needs room above the target's own permission, and the target must be a direct project member.
  private async assertCanGrant({
    actor,
    projectId,
    target,
    actorPermission,
    rules,
    message
  }: TTargetInput & {
    actorPermission: ProjectPermission;
    rules: () => Promise<unknown>;
    message: string;
  }) {
    const usesNewPrivilegeSystem = actor.org.shouldUseNewPrivilegeSystem;
    const { actor: targetActor, userEmail } = await memberActorContext(
      this.actorContextService,
      this.projectPrivilegeLookupStore,
      this.identityReader,
      {
        requester: actor,
        target
      }
    );
    const targetPermission = await this.secretsPermissionService.getProjectPermissionWithFolderGrants({
      actor: targetActor,
      projectId
    });

    let targetIdentifier: string | undefined;
    if (usesNewPrivilegeSystem) {
      targetIdentifier = target.type === ActorType.USER ? userEmail : target.id;
    }

    actorPermission.assertCanGrantPrivilege({
      targetType: target.type,
      rules: await rules(),
      target: targetPermission,
      targetIdentifier,
      message
    });

    const isDirectMember = targetPermission.memberships.some(
      (membership) => membership.actor.type === target.type && membership.actor.id === target.id
    );
    if (!isDirectMember) throw noMembership();
  }
}
