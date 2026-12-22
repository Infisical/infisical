import { AccessScope, ProjectMembershipRole, ProjectType, TemporaryPermissionMode } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TMembershipService, TRoleInput, TRoleService } from "@app/domains/platform/access-control/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  isCustomProjectRole,
  ProjectPermission,
  ProjectPermissionIdentityActions,
  ProjectPermissionSub,
  TProjectPermissionService,
  TProjectsService
} from "@app/domains/platform/projects/ce/module";

import { Identity, TIdentityRecord } from "../../models/identity";
import {
  TCreateProjectIdentityRole,
  TFolderGrantPermissions,
  TIdentityDetails,
  TIdentityMetadataInput,
  TIdentityStore,
  TIdentityWithMetadata,
  TLockoutCache,
  TPage,
  TProjectIdentityService,
  TProjectMemberPolicy,
  TTemplateManagedIdentities
} from "../dependencies";
import { IdentityDirectory } from "../helpers/identity-directory";
import { IdentityLifecycle, TRoleAssignment } from "../helpers/identity-lifecycle";
import {
  assertIdentitySeatAvailable,
  assertNotDisablingSelf,
  CUSTOM_ROLE_NEEDS_RBAC,
  DISABLE_MORE_PRIVILEGED,
  V2_DELETE_PROTECTED
} from "../helpers/identity-plan-rules";

// Products whose members hold Admin or Member only: an identity created there without roles starts as a Member.
const MEMBER_BY_DEFAULT = new Set<string>([ProjectType.CertificateManager, ProjectType.PAM, ProjectType.AgentVault]);

export type TProjectIdentityServiceDeps = {
  identityStore: Pick<TIdentityStore, "findById">;
  identityDirectory: Pick<IdentityDirectory, "findIdentityDetails" | "listIdentities">;
  lockoutCache: Pick<TLockoutCache, "listLockedAuthMethods">;
  lifecycle: IdentityLifecycle;
  membershipService: Pick<TMembershipService, "getMember">;
  folderGrantPermissions: Pick<TFolderGrantPermissions, "getProjectPermissionWithFolderGrants">;
  projectPermissionService: Pick<TProjectPermissionService, "getProjectPermissionByRoles">;
  projectMemberPolicy: TProjectMemberPolicy;
  projectsService: Pick<TProjectsService, "findProject">;
  roleService: Pick<TRoleService, "resolveRoles">;
  licenseService: Pick<TLicenseService, "getPlan" | "getSeatUsage">;
  templateManagedIdentities: TTemplateManagedIdentities;
};

export class ProjectIdentityService implements TProjectIdentityService {
  constructor(private readonly deps: TProjectIdentityServiceDeps) {}

  async createProjectIdentity({
    actor,
    projectId,
    name,
    hasDeleteProtection,
    isDisabled,
    metadata,
    roles
  }: {
    actor: TActorContext;
    projectId: string;
    name: string;
    hasDeleteProtection: boolean;
    isDisabled?: boolean;
    metadata?: TIdentityMetadataInput;
    roles?: TCreateProjectIdentityRole[];
  }): Promise<TIdentityDetails> {
    const permission = await this.deps.folderGrantPermissions.getProjectPermissionWithFolderGrants({
      actor,
      projectId
    });
    permission.assert({
      action: ProjectPermissionIdentityActions.Create,
      subject: ProjectPermissionSub.Identity
    });

    const orgId = actor.org.id;
    const plan = await assertIdentitySeatAvailable(this.deps.licenseService, orgId);

    const projectRoles = roles?.length
      ? await this.resolveRequestedRoles({
          actorPermission: permission,
          projectId,
          roles,
          rbac: plan.has(PlanFeature.Rbac)
        })
      : await this.defaultRole(projectId);

    const identity = Identity.create({
      name,
      orgId,
      projectId,
      hasDeleteProtection,
      isDisabled
    });
    const written = await this.deps.lifecycle.create({
      identity,
      orgRoles: IdentityLifecycle.noAccessOrgRole(),
      project: { projectId, ...projectRoles },
      metadata
    });
    await this.deps.lifecycle.afterCreate({ orgId, inProject: true });
    return { ...identity.toJSON(), authMethods: [], metadata: written };
  }

  async updateProjectIdentity({
    actor,
    projectId,
    identityId,
    name,
    hasDeleteProtection,
    metadata
  }: {
    actor: TActorContext;
    projectId: string;
    identityId: string;
    name?: string;
    hasDeleteProtection?: boolean;
    metadata?: TIdentityMetadataInput;
  }): Promise<TIdentityWithMetadata> {
    const permission = await this.deps.folderGrantPermissions.getProjectPermissionWithFolderGrants({
      actor,
      projectId
    });
    permission.assert({
      action: ProjectPermissionIdentityActions.Edit,
      subject: ProjectPermissionSub.Identity,
      fields: { identityId }
    });

    const identity = await this.requireProjectIdentity(actor, projectId, identityId, { readFrom: ReadFrom.Primary });
    // Metadata isn't part of a template, so it stays editable on a template's identity.
    const isTemplateFieldChanged =
      (name !== undefined && name !== identity.name) ||
      (hasDeleteProtection !== undefined && hasDeleteProtection !== identity.hasDeleteProtection);
    if (isTemplateFieldChanged)
      await this.deps.templateManagedIdentities.assertNotManaged({
        projectId,
        resourceType: "identity",
        resourceIds: [identityId]
      });
    const saved = await this.deps.lifecycle.edit({ actor, identity, name, hasDeleteProtection, metadata });
    return { ...saved.identity.toJSON(), metadata: saved.metadata };
  }

  async setProjectIdentityDisabled({
    actor,
    projectId,
    identityId,
    isDisabled
  }: {
    actor: TActorContext;
    projectId: string;
    identityId: string;
    isDisabled: boolean;
  }): Promise<TIdentityRecord> {
    const permission = await this.deps.folderGrantPermissions.getProjectPermissionWithFolderGrants({
      actor,
      projectId
    });
    permission.assert({
      action: ProjectPermissionIdentityActions.Edit,
      subject: ProjectPermissionSub.Identity,
      fields: { identityId }
    });

    const identity = await this.requireProjectIdentity(actor, projectId, identityId, { readFrom: ReadFrom.Primary });
    await this.deps.lifecycle.assertMayModify(actor, identityId);
    assertNotDisablingSelf(actor, identityId, isDisabled);

    const target = await this.deps.membershipService.getMember(
      { scope: AccessScope.Project, orgId: actor.org.id, projectId },
      Actor.identity(identityId)
    );
    const held = await this.deps.projectPermissionService.getProjectPermissionByRoles({
      projectId,
      roles: target ? target.boundedRoleSlugs() : [],
      ignoreUnresolvedRoles: true
    });
    permission.assertOutranks({
      actions: ProjectPermissionIdentityActions.Edit,
      subject: ProjectPermissionSub.Identity,
      fields: { identityId },
      held,
      message: DISABLE_MORE_PRIVILEGED
    });

    const saved = await this.deps.lifecycle.setDisabled({ identity, isDisabled });
    return saved.toJSON();
  }

  async deleteProjectIdentity({
    actor,
    projectId,
    identityId
  }: {
    actor: TActorContext;
    projectId: string;
    identityId: string;
  }): Promise<TIdentityRecord> {
    const permission = await this.deps.folderGrantPermissions.getProjectPermissionWithFolderGrants({
      actor,
      projectId
    });
    permission.assert({
      action: ProjectPermissionIdentityActions.Delete,
      subject: ProjectPermissionSub.Identity,
      fields: { identityId }
    });
    const target = await this.deps.membershipService.getMember(
      { scope: AccessScope.Project, orgId: actor.org.id, projectId },
      Actor.identity(identityId)
    );
    const held = await this.deps.projectPermissionService.getProjectPermissionByRoles({
      projectId,
      roles: target ? target.boundedRoleSlugs() : [],
      ignoreUnresolvedRoles: true
    });
    permission.assertOutranks({
      actions: ProjectPermissionIdentityActions.Delete,
      subject: ProjectPermissionSub.Identity,
      fields: { identityId },
      held,
      message: "Failed to remove a more privileged identity from the project"
    });

    const identity = await this.requireProjectIdentity(actor, projectId, identityId);
    await this.deps.lifecycle.assertMayModify(actor, identityId);
    identity.assertDeletable(V2_DELETE_PROTECTED);
    await this.deps.templateManagedIdentities.assertNotManaged({
      projectId,
      resourceType: "identity",
      resourceIds: [identityId]
    });

    const project = await this.deps.projectsService.findProject(projectId);
    const rule = project
      ? this.deps.projectMemberPolicy.retainAdminIn({
          id: project.id,
          type: project.type
        })
      : undefined;
    await this.deps.lifecycle.delete({
      identity,
      meterOrgId: actor.org.id,
      retainAdmin: rule ? { projectId, rule } : undefined
    });
    return identity.toJSON();
  }

  async getProjectIdentity({
    actor,
    projectId,
    identityId
  }: {
    actor: TActorContext;
    projectId: string;
    identityId: string;
  }): Promise<TIdentityDetails & { activeLockoutAuthMethods: string[] }> {
    const permission = await this.deps.folderGrantPermissions.getProjectPermissionWithFolderGrants({
      actor,
      projectId
    });
    permission.assert({
      action: ProjectPermissionIdentityActions.Read,
      subject: ProjectPermissionSub.Identity,
      fields: { identityId }
    });

    const identity = await this.deps.identityDirectory.findIdentityDetails({
      identityId,
      orgId: actor.org.id,
      projectId
    });
    if (!identity)
      throw new EntityNotFoundError({
        message: `Identity with id ${identityId} not found`
      });
    const activeLockoutAuthMethods = await this.deps.lockoutCache.listLockedAuthMethods(identity.id);
    return { ...identity, activeLockoutAuthMethods };
  }

  // The count is every identity the project owns, before the per-identity Read check drops rows from the page.
  async listProjectIdentities({
    actor,
    projectId,
    limit,
    offset,
    search
  }: TPage & {
    actor: TActorContext;
    projectId: string;
    search?: string;
  }): Promise<{
    docs: TIdentityWithMetadata[];
    count: number;
  }> {
    const permission = await this.deps.folderGrantPermissions.getProjectPermissionWithFolderGrants({
      actor,
      projectId
    });
    permission.assert({
      action: ProjectPermissionIdentityActions.Read,
      subject: ProjectPermissionSub.Identity
    });

    const { docs, count } = await this.deps.identityDirectory.listIdentities({
      orgId: actor.org.id,
      projectId,
      search,
      offset,
      limit
    });
    return {
      count,
      docs: docs.filter((identity) =>
        permission.can({
          action: ProjectPermissionIdentityActions.Read,
          subject: ProjectPermissionSub.Identity,
          fields: { identityId: identity.id }
        })
      )
    };
  }

  // Clients rely on this refusal order: permanent role, product roles, privilege boundary, plan, unknown custom role,
  // then the temporary mode.
  private async resolveRequestedRoles({
    actorPermission,
    projectId,
    roles,
    rbac
  }: {
    actorPermission: ProjectPermission;
    projectId: string;
    roles: TCreateProjectIdentityRole[];
    rbac: boolean;
  }): Promise<TRoleAssignment> {
    if (roles.every((role) => role.isTemporary)) {
      throw new RuleViolationError({
        message: "Identity must have at least one permanent role"
      });
    }
    const project = await this.deps.projectsService.findProject(projectId);
    this.deps.projectMemberPolicy.assertAllowsRoleSlugs(project?.type, roles);

    const requested = await this.deps.projectPermissionService.getProjectPermissionByRoles({
      projectId,
      roles: roles.filter((role) => role.role !== ProjectMembershipRole.NoAccess).map((role) => role.role)
    });
    requested.forEach((rolePermission) => {
      actorPermission.assertBounds({
        actions: [ProjectPermissionIdentityActions.AssignRole, ProjectPermissionIdentityActions.GrantPrivileges],
        subject: ProjectPermissionSub.Identity,
        targets: [
          {
            permission: rolePermission.permission,
            roleSlug: rolePermission.role?.slug
          }
        ],
        message: "Failed to create identity project membership"
      });
    });

    const customSlugs = roles.filter((role) => isCustomProjectRole(role.role)).map((role) => role.role);
    if (customSlugs.length && !rbac) throw new RuleViolationError({ message: CUSTOM_ROLE_NEEDS_RBAC });
    const resolved = customSlugs.length
      ? (
          await this.deps.roleService.resolveRoles({
            owner: { projectId },
            slugs: customSlugs,
            builtInSlugs: Object.values(ProjectMembershipRole),
            ignoreUnresolvedRoles: true
          })
        ).filter((role) => role.role)
      : [];
    if (resolved.length !== customSlugs.length) {
      throw new EntityNotFoundError({
        message: "One or more custom roles not found"
      });
    }

    const roleInputs: TRoleInput[] = roles.map((role) => {
      if (!role.isTemporary) return { role: role.role, isTemporary: false };
      if (role.temporaryMode !== TemporaryPermissionMode.Relative) {
        throw new RuleViolationError({
          message: "Only relative temporary permission mode is supported"
        });
      }
      return {
        role: role.role,
        isTemporary: true,
        temporaryRange: role.temporaryRange,
        temporaryAccessStartTime: role.temporaryAccessStartTime
      };
    });
    return {
      roles: roleInputs,
      customRoleIds: new Map(resolved.map((role) => [role.slug, role.role?.id as string]))
    };
  }

  private async defaultRole(projectId: string): Promise<TRoleAssignment> {
    const project = await this.deps.projectsService.findProject(projectId);
    const role =
      project && MEMBER_BY_DEFAULT.has(project.type) ? ProjectMembershipRole.Member : ProjectMembershipRole.NoAccess;
    return { roles: [{ role, isTemporary: false }], customRoleIds: new Map() };
  }

  private async requireProjectIdentity(
    actor: TActorContext,
    projectId: string,
    identityId: string,
    options?: TReadOptions
  ): Promise<Identity> {
    const identity = await this.deps.identityStore.findById(identityId, options);
    if (!identity || !identity.isOwnedBy(actor.org.id) || identity.projectId !== projectId) {
      throw new EntityNotFoundError({
        message: `Identity with id ${identityId} not found`
      });
    }
    return identity;
  }
}
