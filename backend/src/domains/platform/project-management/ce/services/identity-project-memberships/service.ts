import { AccessScope, TMemberships } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService, TRoleAssignmentRecord, TRoleInput } from "@app/domains/platform/access-control/ce/module";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import {
  TAvailableIdentity,
  TIdentityMembershipDetails,
  TIdentityMembershipView,
  TIdentityService,
  TProjectIdentityMember
} from "@app/domains/platform/machine-identities/ce/module";
import {
  OrgPermissionIdentityActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionIdentityActions,
  ProjectPermissionSub,
  TProjectPermissionService,
  TProjectsService
} from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { OrderByDirection } from "@app/lib/types";

import { ProjectMemberKind } from "../../models/project-member-rules";
import { TFolderAccessRosterCache, TProjectManagementStores } from "../dependencies";
import { TProjectMembershipService } from "../project-membership/service";

export enum ProjectIdentityOrderBy {
  Name = "name"
}

type TWithLockouts<T extends { identity: object }> = T & {
  identity: T["identity"] & { activeLockoutAuthMethods: string[] };
};

type TProjectIdentityInput = { actor: TActorContext; projectId: string; identityId: string };

export type TIdentityProjectMembershipService = {
  // An identity of the actor's org, not one a project owns. Refuses one already in the project.
  createMembership(input: TProjectIdentityInput & { roles: TRoleInput[] }): Promise<TMemberships>;
  updateMembership(
    input: TProjectIdentityInput & { roles: TRoleInput[] }
  ): Promise<TMemberships & { roles: (TRoleAssignmentRecord & { membershipId: string })[] }>;
  // totalCount counts every match; docs leave out the identities the actor's permission conditions hide.
  listMemberships(input: {
    actor: TActorContext;
    projectId: string;
    limit?: number;
    offset?: number;
    identityName?: string;
    roles?: string[];
  }): Promise<{ docs: TWithLockouts<TIdentityMembershipView>[]; totalCount: number }>;
  getMembership(input: TProjectIdentityInput): Promise<TWithLockouts<TIdentityMembershipDetails>>;
  // Gated on org identity read: it lists org identities.
  listAvailableIdentities(input: { actor: TActorContext; projectId: string }): Promise<TAvailableIdentity[]>;
  // The deprecated /identity-memberships routes. Plain project permission, without folder grants.
  listProjectIdentities(input: {
    actor: TActorContext;
    projectId: string;
    limit?: number;
    offset?: number;
    orderBy?: ProjectIdentityOrderBy;
    orderDirection?: OrderByDirection;
    search?: string;
  }): Promise<{ identityMemberships: TProjectIdentityMember[]; totalCount: number }>;
  getProjectIdentityByIdentityId(input: TProjectIdentityInput): Promise<TProjectIdentityMember>;
  getProjectIdentityByMembershipId(input: {
    actor: TActorContext;
    identityMembershipId: string;
  }): Promise<TProjectIdentityMember>;
};

export class IdentityProjectMembershipService implements TIdentityProjectMembershipService {
  constructor(
    private readonly projectMembershipService: Pick<
      TProjectMembershipService,
      "assertRolesAllowed" | "authorizeAdd" | "authorizeUpdate" | "within"
    >,
    private readonly membershipService: Pick<TMembershipService, "findIdentitiesWithActiveOrgAccess" | "getMemberById">,
    private readonly identityService: Pick<
      TIdentityService,
      | "findById"
      | "findIdentityMembership"
      | "pageIdentityMemberships"
      | "listAvailableIdentities"
      | "listProjectIdentityMembers"
      | "countProjectIdentityMembers"
      | "listLockedAuthMethods"
    >,
    private readonly projectsService: Pick<TProjectsService, "findProject">,
    private readonly orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">,
    private readonly secretsPermissionService: Pick<TSecretsPermissionService, "getProjectPermissionWithFolderGrants">,
    private readonly projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission">,
    private readonly usageMeteringService: Pick<TUsageMeteringService, "emit">,
    private readonly folderAccessRosterCache: TFolderAccessRosterCache,
    private readonly transactionRunner: TTransactionRunner<TProjectManagementStores>
  ) {}

  async createMembership({
    actor,
    projectId,
    identityId,
    roles
  }: TProjectIdentityInput & { roles: TRoleInput[] }): Promise<TMemberships> {
    await this.projectMembershipService.assertRolesAllowed({ projectId, kind: ProjectMemberKind.Identity, roles });
    const addition = await this.projectMembershipService.authorizeAdd({
      actor,
      projectId,
      kind: ProjectMemberKind.Identity,
      roles,
      checkTargets: async () => {
        await this.assertIdentityInOrg(identityId, actor.org.id);
        const identity = await this.requireIdentity(identityId);
        if (identity.isProjectManaged()) {
          throw new RuleViolationError({
            message: "Failed to create project membership for a project scoped identity"
          });
        }
        return [{ member: Actor.identity(identityId), fields: { identityId: identity.id } }];
      }
    });

    const [added] = await this.transactionRunner.run(({ tx }) =>
      this.projectMembershipService.within(tx).addMembers({ addition, ifAlreadyMember: "refuse" })
    );
    const { roles: _roles, ...membership } = added.toJSON();

    // A direct project member counts toward both identity meters.
    this.usageMeteringService.emit(actor.org.id, Meter.SecretIdentities);
    this.usageMeteringService.emit(actor.org.id, Meter.PamIdentities);
    await this.folderAccessRosterCache.invalidate(projectId);
    return membership;
  }

  async updateMembership({
    actor,
    projectId,
    identityId,
    roles
  }: TProjectIdentityInput & { roles: TRoleInput[] }): Promise<
    TMemberships & { roles: (TRoleAssignmentRecord & { membershipId: string })[] }
  > {
    const change = await this.projectMembershipService.authorizeUpdate({
      actor,
      projectId,
      kind: ProjectMemberKind.Identity,
      member: Actor.identity(identityId),
      roles,
      checkTarget: async () => {
        const identity = await this.requireIdentity(identityId);
        if (identity.projectId && identity.projectId !== projectId) {
          throw new RuleViolationError({
            message: "Failed to update project membership for a project scoped identity"
          });
        }
        if (!identity.projectId) await this.assertIdentityInOrg(identityId, actor.org.id);
        return { identityId };
      }
    });

    const membership = await this.transactionRunner.run(({ tx }) =>
      this.projectMembershipService.within(tx).applyChange(change)
    );
    const { roles: changed, ...row } = membership.toJSON();
    return { ...row, roles: changed.map((role) => ({ ...role, membershipId: row.id })) };
  }

  async listMemberships({
    actor,
    projectId,
    limit,
    offset,
    identityName,
    roles
  }: {
    actor: TActorContext;
    projectId: string;
    limit?: number;
    offset?: number;
    identityName?: string;
    roles?: string[];
  }): Promise<{ docs: TWithLockouts<TIdentityMembershipView>[]; totalCount: number }> {
    const permission = await this.secretsPermissionService.getProjectPermissionWithFolderGrants({ actor, projectId });
    permission.assert({ action: ProjectPermissionIdentityActions.Read, subject: ProjectPermissionSub.Identity });

    const { docs, totalCount } = await this.identityService.pageIdentityMemberships({
      scope: { scope: AccessScope.Project, orgId: actor.org.id, projectId },
      limit,
      offset,
      name: identityName,
      roles
    });
    const visible = docs.filter((doc) =>
      permission.can({
        action: ProjectPermissionIdentityActions.Read,
        subject: ProjectPermissionSub.Identity,
        fields: { identityId: doc.identity.id }
      })
    );
    return { docs: await Promise.all(visible.map((doc) => this.withLockouts(doc))), totalCount };
  }

  async getMembership({
    actor,
    projectId,
    identityId
  }: TProjectIdentityInput): Promise<TWithLockouts<TIdentityMembershipDetails>> {
    const permission = await this.secretsPermissionService.getProjectPermissionWithFolderGrants({ actor, projectId });
    permission.assert({
      action: ProjectPermissionIdentityActions.Read,
      subject: ProjectPermissionSub.Identity,
      fields: { identityId }
    });

    const membership = await this.identityService.findIdentityMembership({
      scope: { scope: AccessScope.Project, orgId: actor.org.id, projectId },
      identityId
    });
    if (!membership) throw new EntityNotFoundError({ message: "Identity membership not found" });
    return this.withLockouts(membership);
  }

  async listAvailableIdentities({
    actor,
    projectId
  }: {
    actor: TActorContext;
    projectId: string;
  }): Promise<TAvailableIdentity[]> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionIdentityActions.Read, subject: OrgPermissionSubjects.Identity });
    const project = await this.projectsService.findProject(projectId);
    if (project?.orgId !== actor.org.id) {
      throw new EntityNotFoundError({ message: `Project with ID '${projectId}' not found` });
    }

    return this.identityService.listAvailableIdentities({
      scope: { scope: AccessScope.Project, orgId: actor.org.id, projectId },
      rootOrgId: actor.org.rootOrgId
    });
  }

  async listProjectIdentities({
    actor,
    projectId,
    limit,
    offset,
    orderBy,
    orderDirection,
    search
  }: {
    actor: TActorContext;
    projectId: string;
    limit?: number;
    offset?: number;
    orderBy?: ProjectIdentityOrderBy;
    orderDirection?: OrderByDirection;
    search?: string;
  }): Promise<{ identityMemberships: TProjectIdentityMember[]; totalCount: number }> {
    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIdentityActions.Read, subject: ProjectPermissionSub.Identity });

    const members = await this.identityService.listProjectIdentityMembers({
      projectId,
      limit,
      offset,
      orderBy,
      orderDirection,
      search
    });
    const totalCount = await this.identityService.countProjectIdentityMembers({ projectId, search });
    const identityMemberships = members.filter((member) =>
      permission.can({
        action: ProjectPermissionIdentityActions.Read,
        subject: ProjectPermissionSub.Identity,
        fields: { identityId: member.identity.id }
      })
    );
    return { identityMemberships, totalCount };
  }

  async getProjectIdentityByIdentityId({
    actor,
    projectId,
    identityId
  }: TProjectIdentityInput): Promise<TProjectIdentityMember> {
    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionIdentityActions.Read,
      subject: ProjectPermissionSub.Identity,
      fields: { identityId }
    });

    const [member] = await this.identityService.listProjectIdentityMembers({ projectId, identityId });
    if (!member) {
      throw new EntityNotFoundError({
        message: `Project membership for identity with ID '${identityId} in project with ID '${projectId}' not found`
      });
    }
    return member;
  }

  async getProjectIdentityByMembershipId({
    actor,
    identityMembershipId
  }: {
    actor: TActorContext;
    identityMembershipId: string;
  }): Promise<TProjectIdentityMember> {
    const notFound = () =>
      new EntityNotFoundError({ message: `Project membership with ID '${identityMembershipId}' not found` });
    const membership = await this.membershipService.getMemberById(identityMembershipId);
    if (
      !membership ||
      membership.scope !== AccessScope.Project ||
      membership.orgId !== actor.org.id ||
      !membership.projectId ||
      membership.actor.type !== ActorType.IDENTITY
    ) {
      throw notFound();
    }
    const { projectId } = membership;
    const identityId = membership.actor.id;

    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionIdentityActions.Read,
      subject: ProjectPermissionSub.Identity,
      fields: { identityId }
    });

    const [member] = await this.identityService.listProjectIdentityMembers({ projectId, identityId });
    if (!member) throw notFound();
    return member;
  }

  // The same rule as every other add (an active own row, or none and an active group). Reconcile revokes the project
  // row if the group path goes.
  private async assertIdentityInOrg(identityId: string, orgId: string) {
    const withOrgAccess = await this.membershipService.findIdentitiesWithActiveOrgAccess(orgId, [identityId]);
    if (!withOrgAccess.has(identityId)) {
      throw new RuleViolationError({
        message: `Machine identity '${identityId}' is not an active member of this organization`
      });
    }
  }

  private async requireIdentity(identityId: string) {
    const identity = await this.identityService.findById(identityId);
    if (!identity) throw new EntityNotFoundError({ message: `Identity with ID '${identityId}' not found` });
    return identity;
  }

  private async withLockouts<T extends { identity: { id: string } }>(doc: T): Promise<TWithLockouts<T>> {
    return {
      ...doc,
      identity: {
        ...doc.identity,
        activeLockoutAuthMethods: await this.identityService.listLockedAuthMethods(doc.identity.id)
      }
    };
  }
}
