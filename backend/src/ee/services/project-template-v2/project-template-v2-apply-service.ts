import { Knex } from "knex";

import { AccessScope, OrgMembershipRole, ProjectType } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { Membership, Role, TMembershipService, TRoleService } from "@app/domains/platform/access-control/ce/module";
import {
  Meter,
  PlanLimit,
  SeatUsage,
  TLicenseService,
  TUsageMeteringService
} from "@app/domains/platform/license/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { ProjectProductPolicy } from "@app/domains/platform/project-management/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { logger } from "@app/lib/logger";
import { invalidateFolderAccessCache } from "@app/services/folder-permission/folder-permission-fns";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TProjectEnvDALFactory } from "@app/services/project-env/project-env-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TSecretFolderDALFactory } from "@app/services/secret-folder/secret-folder-dal";

import { TGroupDALFactory } from "../group/group-dal";
import {
  linkOf,
  planProjectTemplateApply,
  summarizeApplyPlan,
  TApplyOperation,
  TApplyPlan,
  TApplyPlanSummary,
  TApplyTemporaryRole,
  TProjectApplyAccess,
  TProjectApplyState
} from "./project-template-v2-apply-fns";
import { TProjectTemplateV2DALFactory } from "./project-template-v2-dal";
import {
  ProjectTemplateV2LinkStatus,
  ProjectTemplateV2ResourceType,
  TProjectTemplateV2Definition
} from "./project-template-v2-types";

// Longer than the transaction's statement timeout, so the lock can't lapse while a project is still applying.
const ENVIRONMENT_LOCK_TTL_MS = 60_000;
const APPLY_STATEMENT_TIMEOUT_MS = 30_000;

export const APPLY_FAILED_UNEXPECTEDLY =
  "Something went wrong applying the template. Retry, and contact support if it keeps failing.";
const TEMPLATE_CHANGED =
  "The template changed after this apply started. Apply again to update this project to the latest version.";
const IDENTITY_SEATS_EXHAUSTED =
  "This project needs new machine identities, and your plan has no identity seats left. Free up seats or upgrade your plan, then retry.";

type TProjectApplyServiceDep = {
  projectTemplateV2DAL: TProjectTemplateV2DALFactory;
  projectDAL: Pick<TProjectDALFactory, "findById">;
  orgDAL: Pick<TOrgDALFactory, "findById" | "findActorsWithActiveOrgAccess">;
  groupDAL: Pick<TGroupDALFactory, "findByOrgId">;
  projectEnvDAL: Pick<
    TProjectEnvDALFactory,
    "findByProjectIdIncludingPendingDeletion" | "create" | "updateById" | "transaction"
  >;
  folderDAL: Pick<TSecretFolderDALFactory, "create">;
  membershipService: Pick<TMembershipService, "within" | "listMembers">;
  roleService: Pick<TRoleService, "listRoles">;
  machineIdentityService: Pick<TIdentityService, "within" | "findByIds">;
  organizationsService: Pick<TOrganizationsService, "within">;
  licenseService: Pick<TLicenseService, "getPlan" | "getSeatCountScope">;
  secretsPermissionService: Pick<TSecretsPermissionService, "within">;
  usageMeteringService: Pick<TUsageMeteringService, "emit" | "syncSeats">;
  keyStore: Pick<TKeyStoreFactory, "acquireLock" | "setItemWithExpiry" | "deleteItem" | "incrementSeededWithExpiry">;
};

export type TProjectTemplateV2ApplyServiceFactory = ReturnType<typeof projectTemplateV2ApplyServiceFactory>;

export type TProjectApplyOutcome =
  | { outcome: "superseded" }
  | { outcome: "retry" }
  | { outcome: "skipped" | "failed"; reason: string }
  | { outcome: "applied"; summary: TApplyPlanSummary; orgId: string; warnings: string[] };

const projectScope = (orgId: string, projectId: string) => ({ scope: AccessScope.Project, orgId, projectId }) as const;

const roleSlugOf = (assignment: Membership["roles"][number]) => assignment.customRoleSlug ?? assignment.role;

const toApplyMemberships = (memberships: Membership[]): TProjectApplyState["memberships"] =>
  memberships.flatMap((membership) => {
    const { actor } = membership;
    if (actor.type !== "user" && actor.type !== "group" && actor.type !== "identity") return [];
    return [
      {
        id: membership.id,
        actorType: actor.type,
        actorId: actor.id,
        permanentRoles: membership.roles.filter((role) => role.isPermanent).map(roleSlugOf),
        temporaryRoles: membership.roles
          .filter((role) => role.isTemporary)
          .map((role) => ({
            role: roleSlugOf(role),
            temporaryRange: role.temporaryRange,
            temporaryAccessStartTime: role.temporaryAccessStartTime
          }))
      }
    ];
  });

const templateActorIds = (definition: TProjectTemplateV2Definition) => ({
  userIds: definition.users.items.map((user) => user.userId),
  identityIds: definition.identities.items.flatMap((identity) => identity.identityId ?? [])
});

const toRoleInputs = (roles: string[], temporaryRoles: TApplyTemporaryRole[]) => [
  ...roles.map((role) => ({ role, isTemporary: false })),
  ...temporaryRoles.map((role) => ({
    role: role.role,
    isTemporary: true,
    temporaryRange: role.temporaryRange,
    temporaryAccessStartTime: role.temporaryAccessStartTime
  }))
];

export const projectTemplateV2ApplyServiceFactory = ({
  projectTemplateV2DAL,
  projectDAL,
  orgDAL,
  groupDAL,
  projectEnvDAL,
  folderDAL,
  membershipService,
  roleService,
  machineIdentityService,
  organizationsService,
  licenseService,
  secretsPermissionService,
  usageMeteringService,
  keyStore
}: TProjectApplyServiceDep) => {
  const $buildState = async ({
    environments,
    roles,
    memberships,
    projectId,
    links,
    findIdentities
  }: {
    environments: { id: string; name: string; slug: string; position: number; deleteAfter?: Date | null }[];
    roles: Role[];
    memberships: Membership[];
    projectId: string;
    links: TProjectApplyState["links"];
    findIdentities: (identityIds: string[]) => Promise<{ id: string; name: string; projectId?: string | null }[]>;
  }): Promise<TProjectApplyState> => {
    const applyMemberships = toApplyMemberships(memberships);
    const identityIds = applyMemberships.flatMap((membership) =>
      membership.actorType === "identity" ? [membership.actorId] : []
    );
    const identities = identityIds.length ? await findIdentities(identityIds) : [];
    return {
      environments: environments.map(({ id, name, slug, position, deleteAfter }) => ({
        id,
        name,
        slug,
        position,
        isDeleted: Boolean(deleteAfter)
      })),
      roles: roles.map((role) => ({
        id: role.id,
        name: role.name,
        slug: role.slug,
        permissions: role.toJSON().permissions
      })),
      memberships: applyMemberships,
      identities: identities
        .filter((identity) => identity.projectId === projectId)
        .map((identity) => ({ id: identity.id, name: identity.name })),
      links
    };
  };

  const $limitsFor = (plan: Awaited<ReturnType<TLicenseService["getPlan"]>>) => ({
    exceedsEnvironmentLimit: (count: number) => plan.exceeds(PlanLimit.Environments, count, 0),
    environmentLimit: plan.limit(PlanLimit.Environments) ?? null
  });

  // Plans one project from replica reads, for the preview. Nothing is locked or written.
  const previewProject = async ({
    definition,
    type,
    project
  }: {
    definition: TProjectTemplateV2Definition;
    type: ProjectType;
    project: { id: string; orgId: string };
  }) => {
    const [plan, environments, roles, memberships, links, groups, org] = await Promise.all([
      licenseService.getPlan(project.orgId),
      projectEnvDAL.findByProjectIdIncludingPendingDeletion(project.id),
      roleService.listRoles({ projectId: project.id }),
      membershipService.listMembers(projectScope(project.orgId, project.id)),
      projectTemplateV2DAL.listResourceLinks([project.id]),
      groupDAL.findByOrgId(project.orgId),
      orgDAL.findById(project.orgId)
    ]);
    const actorIds = templateActorIds(definition);
    const withAccess = await orgDAL.findActorsWithActiveOrgAccess({ orgId: org.id, ...actorIds });
    const state = await $buildState({
      environments,
      roles,
      memberships,
      projectId: project.id,
      links,
      findIdentities: (identityIds) => machineIdentityService.findByIds(identityIds)
    });
    return planProjectTemplateApply({
      definition,
      withEnvironments: ProjectProductPolicy.forType(type).templatesCarryEnvironments,
      state,
      access: { ...withAccess, groupIds: new Set(groups.map((group) => group.id)) },
      limits: $limitsFor(plan)
    });
  };

  const $customRoleIds = async (memberships: ReturnType<TMembershipService["within"]>, projectId: string) => {
    const roles = await memberships.listRoles({ projectId });
    return new Map(roles.map((role) => [role.slug, role.id]));
  };

  const $execute = async ({
    tx,
    plan,
    templateId,
    project
  }: {
    tx: Knex;
    plan: TApplyPlan;
    templateId: string;
    project: { id: string; orgId: string };
  }) => {
    const sealed = sealKnexTransaction(tx);
    const memberships = membershipService.within(sealed);
    const identities = machineIdentityService.within(sealed);
    const scope = projectScope(project.orgId, project.id);
    const newLinks: { resourceType: string; resourceId: string; templateItemId: string }[] = [];
    const byType = <T extends TApplyOperation["type"]>(type: T) =>
      plan.operations.filter(
        (operation): operation is Extract<TApplyOperation, { type: T }> => operation.type === type
      );

    await projectTemplateV2DAL.deleteResourceLinks(
      [...byType("unlink"), ...byType("drop-link")].map((operation) => operation.linkId),
      tx
    );

    // Environments. The position constraint is deferred, so rows can share a position until the transaction ends.
    const createdEnvIds = new Map<string, string>();
    const positionOfItem = new Map(
      plan.environmentPositions.flatMap((entry) =>
        entry.templateItemId ? [[entry.templateItemId, entry.position]] : []
      )
    );
    for (const operation of byType("create-environment")) {
      // eslint-disable-next-line no-await-in-loop
      const env = await projectEnvDAL.create(
        {
          projectId: project.id,
          name: operation.name,
          slug: operation.slug,
          position: positionOfItem.get(operation.templateItemId) ?? 1
        },
        tx
      );
      // eslint-disable-next-line no-await-in-loop
      await folderDAL.create({ name: "root", parentId: null, envId: env.id, version: 1 }, tx);
      createdEnvIds.set(operation.templateItemId, env.id);
      newLinks.push({
        resourceType: ProjectTemplateV2ResourceType.Environment,
        resourceId: env.id,
        templateItemId: operation.templateItemId
      });
    }
    for (const operation of byType("update-environment")) {
      // eslint-disable-next-line no-await-in-loop
      await projectEnvDAL.updateById(operation.environmentId, { name: operation.name }, tx);
    }
    for (const entry of plan.environmentPositions) {
      if (entry.environmentId) {
        // eslint-disable-next-line no-await-in-loop
        await projectEnvDAL.updateById(entry.environmentId, { position: entry.position }, tx);
      }
    }
    // A rename or a reorder changes what folder grants match, so their cached version has to move.
    if (byType("update-environment").length || plan.environmentPositions.length)
      await secretsPermissionService.within(sealed).invalidateFolderGrants({ projectIds: [project.id] });

    // Roles before members, since members can hold them.
    const createdRoles = await memberships.createRoles(
      byType("create-role").map((operation) =>
        Role.copyStored({
          owner: { projectId: project.id },
          name: operation.name,
          slug: operation.slug,
          permissions: operation.permissions as unknown[]
        })
      )
    );
    createdRoles.forEach((role) => {
      const operation = byType("create-role").find((candidate) => candidate.slug === role.slug);
      if (operation)
        newLinks.push({
          resourceType: ProjectTemplateV2ResourceType.Role,
          resourceId: role.id,
          templateItemId: operation.templateItemId
        });
    });
    await memberships.changeRoles(
      { projectId: project.id },
      byType("update-role").map((operation) => ({
        roleId: operation.roleId,
        changes: { name: operation.name, slug: operation.slug, rules: operation.rules as never }
      }))
    );

    const customRoleIds = await $customRoleIds(memberships, project.id);
    const customRolesFor = (roles: string[]) =>
      new Map(roles.flatMap((slug) => (customRoleIds.has(slug) ? [[slug, customRoleIds.get(slug) as string]] : [])));
    const actorOf = (actorType: "user" | "group" | "identity", actorId: string) => {
      if (actorType === "user") return Actor.user(actorId);
      if (actorType === "identity") return Actor.identity(actorId);
      return Actor.group(actorId);
    };

    for (const operation of byType("add-member")) {
      // eslint-disable-next-line no-await-in-loop
      const { added } = await memberships.addMembers({
        scope,
        actors: [actorOf(operation.actorType, operation.actorId)],
        roles: toRoleInputs(operation.roles, []),
        customRoleIds: customRolesFor(operation.roles)
      });
      if (added.length)
        newLinks.push({
          resourceType: ProjectTemplateV2ResourceType.Membership,
          resourceId: added[0].id,
          templateItemId: operation.templateItemId
        });
    }
    for (const operation of byType("change-member")) {
      const slugs = [...operation.roles, ...operation.temporaryRoles.map((role) => role.role)];
      // eslint-disable-next-line no-await-in-loop
      await memberships.changeMembership({
        membershipId: operation.membershipId,
        roles: { roles: toRoleInputs(operation.roles, operation.temporaryRoles), customRoleIds: customRolesFor(slugs) }
      });
    }

    for (const operation of byType("create-identity")) {
      // eslint-disable-next-line no-await-in-loop
      const identity = await identities.createIdentity({
        name: operation.name,
        orgId: project.orgId,
        projectId: project.id
      });
      // eslint-disable-next-line no-await-in-loop
      await memberships.addMembers({
        scope: { scope: AccessScope.Organization, orgId: project.orgId },
        actors: [Actor.identity(identity.id)],
        roles: [{ role: OrgMembershipRole.NoAccess, isTemporary: false }],
        customRoleIds: new Map()
      });
      // eslint-disable-next-line no-await-in-loop
      await memberships.addMembers({
        scope,
        actors: [Actor.identity(identity.id)],
        roles: toRoleInputs(operation.roles, []),
        customRoleIds: customRolesFor(operation.roles)
      });
      newLinks.push({
        resourceType: ProjectTemplateV2ResourceType.Identity,
        resourceId: identity.id,
        templateItemId: operation.templateItemId
      });
    }
    for (const operation of byType("update-identity")) {
      // eslint-disable-next-line no-await-in-loop
      if (operation.name) await identities.renameIdentity({ identityId: operation.identityId, name: operation.name });
      const slugs = [...operation.roles, ...operation.temporaryRoles.map((role) => role.role)];
      if (operation.membershipId) {
        // eslint-disable-next-line no-await-in-loop
        await memberships.changeMembership({
          membershipId: operation.membershipId,
          roles: {
            roles: toRoleInputs(operation.roles, operation.temporaryRoles),
            customRoleIds: customRolesFor(slugs)
          }
        });
      } else {
        // eslint-disable-next-line no-await-in-loop
        await memberships.addMembers({
          scope,
          actors: [Actor.identity(operation.identityId)],
          roles: toRoleInputs(operation.roles, []),
          customRoleIds: customRolesFor(operation.roles)
        });
      }
    }

    plan.operations.forEach((operation) => {
      const link = linkOf(operation);
      if (link?.resourceId)
        newLinks.push({
          resourceType: link.resourceType,
          resourceId: link.resourceId,
          templateItemId: link.templateItemId
        });
    });
    await projectTemplateV2DAL.insertResourceLinks(
      newLinks.map((link) => ({ ...link, templateId, projectId: project.id })),
      tx
    );

    return {
      membersChanged:
        byType("add-member").length +
          byType("change-member").length +
          byType("create-identity").length +
          byType("update-identity").length >
        0,
      identitiesCreated: byType("create-identity").length
    };
  };

  // Applies one revision to one project in one short transaction. Owned by the run that queued the project: a newer run
  // or a retry takes the link over, and this run then does nothing.
  const applyToProject = async ({
    templateId,
    projectId,
    runId,
    revision
  }: {
    templateId: string;
    projectId: string;
    runId: string;
    revision: number;
  }): Promise<TProjectApplyOutcome> => {
    const project = await projectDAL.findById(projectId);
    if (!project || project.deleteAfter) return { outcome: "superseded" };
    const org = await orgDAL.findById(project.orgId);
    const rootOrgId = org.rootOrgId ?? org.id;
    const plan = await licenseService.getPlan(project.orgId);
    const seatCountScope = licenseService.getSeatCountScope(project.orgId);

    const lock = await keyStore
      .acquireLock([KeyStorePrefixes.ProjectEnvironmentLock(projectId)], ENVIRONMENT_LOCK_TTL_MS)
      .catch(() => null);
    if (!lock) return { outcome: "retry" };

    let applied: { membersChanged: boolean; identitiesCreated: number } | null = null;
    try {
      // Environment writers that couldn't take the lock wait for this marker, so it stays unset while this runs.
      await keyStore.deleteItem(KeyStorePrefixes.WaitUntilReadyProjectEnvironmentOperation(projectId));

      const outcome = await projectEnvDAL.transaction(async (tx): Promise<TProjectApplyOutcome> => {
        await tx.raw(`SET LOCAL statement_timeout = ${APPLY_STATEMENT_TIMEOUT_MS}`);
        // Template before link, the order applyTemplate and the fan-out take them in.
        const template = await projectTemplateV2DAL.lockTemplate(templateId, "share", tx);
        if (!template) return { outcome: "superseded" };
        const link = await projectTemplateV2DAL.lockProjectLink(projectId, tx);
        if (!link || link.templateId !== templateId || link.applyRunId !== runId) return { outcome: "superseded" };
        if (template.revision !== revision) {
          await projectTemplateV2DAL.finishProjectRun(
            { projectId, runId, status: ProjectTemplateV2LinkStatus.Skipped, lastError: TEMPLATE_CHANGED },
            tx
          );
          return { outcome: "skipped", reason: TEMPLATE_CHANGED };
        }

        const definition = template.definition as TProjectTemplateV2Definition;
        const sealed = sealKnexTransaction(tx);
        const memberships = membershipService.within(sealed);
        // The org-access locks come first and are taken once for every actor the template names, in the order Access
        // Control uses, so the adds and role changes below never take them out of order.
        const withAccess = await memberships.lockAndFindActorsWithOrgAccess({
          orgId: project.orgId,
          rootOrgId,
          ...templateActorIds(definition)
        });
        const [environments, roles, projectMemberships, links, groups] = await Promise.all([
          projectEnvDAL.findByProjectIdIncludingPendingDeletion(projectId, tx),
          memberships.listRoles({ projectId }),
          memberships.listMembers(projectScope(project.orgId, projectId)),
          projectTemplateV2DAL.listResourceLinks([projectId], tx),
          groupDAL.findByOrgId(project.orgId, tx)
        ]);
        const identities = machineIdentityService.within(sealed);
        const state = await $buildState({
          environments,
          roles,
          memberships: projectMemberships,
          projectId,
          links,
          findIdentities: (identityIds) => identities.findByIds(identityIds)
        });
        const access: TProjectApplyAccess = { ...withAccess, groupIds: new Set(groups.map((group) => group.id)) };
        const planned = planProjectTemplateApply({
          definition,
          withEnvironments: ProjectProductPolicy.forType(project.type as ProjectType).templatesCarryEnvironments,
          state,
          access,
          limits: $limitsFor(plan)
        });

        const fail = async (reason: string): Promise<TProjectApplyOutcome> => {
          await projectTemplateV2DAL.finishProjectRun(
            { projectId, runId, status: ProjectTemplateV2LinkStatus.Failed, lastError: reason },
            tx
          );
          return { outcome: "failed", reason };
        };
        if (planned.problems.length) return fail(planned.problems.join(" "));

        const identitiesToCreate = planned.operations.filter(
          (operation) => operation.type === "create-identity"
        ).length;
        if (identitiesToCreate && plan.isLimited(PlanLimit.Identities)) {
          // Counted under the seat lock, so concurrent workers and identity creates can't pass the limit together.
          const counts = await organizationsService.within(sealed).lockAndCountBillableOrgActors(seatCountScope);
          const used = counts ? SeatUsage.fromBillableActors(counts).identitiesUsed : 0;
          if (plan.exceeds(PlanLimit.Identities, used + identitiesToCreate - 1)) return fail(IDENTITY_SEATS_EXHAUSTED);
        }

        applied = await $execute({ tx, plan: planned, templateId, project: { id: projectId, orgId: project.orgId } });
        await projectTemplateV2DAL.finishProjectRun(
          { projectId, runId, status: ProjectTemplateV2LinkStatus.Applied, appliedRevision: revision, lastError: null },
          tx
        );
        return {
          outcome: "applied",
          summary: summarizeApplyPlan(planned),
          orgId: project.orgId,
          warnings: planned.warnings
        };
      });

      if (outcome.outcome === "applied" && applied) {
        const { membersChanged, identitiesCreated } = applied as { membersChanged: boolean; identitiesCreated: number };
        if (membersChanged) {
          await invalidateFolderAccessCache(keyStore, projectId);
          usageMeteringService.emit(project.orgId, Meter.SecretIdentities);
          usageMeteringService.emit(project.orgId, Meter.PamIdentities);
        }
        if (identitiesCreated) {
          await usageMeteringService.syncSeats(project.orgId).catch((error) => {
            logger.error(error, `Project template apply: failed to sync identity seats [orgId=${project.orgId}]`);
          });
          usageMeteringService.emit(project.orgId, Meter.Identities);
        }
      }
      return outcome;
    } finally {
      await keyStore
        .setItemWithExpiry(
          KeyStorePrefixes.WaitUntilReadyProjectEnvironmentOperation(projectId),
          KeyStoreTtls.ProjectEnvironmentOperationMarkerInSeconds,
          "true"
        )
        .catch(() => undefined);
      await lock.release().catch(() => undefined);
    }
  };

  return { previewProject, applyToProject };
};
