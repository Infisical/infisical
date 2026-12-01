import { AccessScope } from "@app/db/schemas";
import { ActorContextMemo } from "@app/domains/lib/actor-context";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { ActorType } from "@app/lib/auth/actor-types";

import { TProjectRoles } from "../models/standard-project-roles";
import { TProjectAccessListener, TProjectsStores } from "../services/dependencies";
import { ProjectPermissionService } from "../services/project-permission/service";
import { ProjectResourcePermissionService } from "../services/project-resource-permission/service";
import { ProjectsService } from "../services/projects/service";
import { InMemoryProjectCache } from "./in-memory-project-cache";
import { InMemoryProjectStore } from "./in-memory-project-store";

// In-memory projects and Access Control, plus the real org permission service on the same grants. `seed` writes
// memberships, roles and privileges; `projectStore.add` writes projects.
export const buildProjects = ({
  projectRoles = [],
  onProjectAccess
}: {
  projectRoles?: TProjectRoles[];
  onProjectAccess?: TProjectAccessListener;
} = {}) => {
  const accessControl = buildAccessControl();
  const projectStore = new InMemoryProjectStore();
  accessControl.membershipStore.useProjects(() => [...projectStore.snapshot().values()]);
  accessControl.privilegeStore.useProjects(() => [...projectStore.snapshot().values()]);
  projectStore.useMemberships((member) => {
    const { memberships, userGroupMembers, identityGroupMembers } = accessControl.grantStore.rows;
    const groupIds = new Set(
      member.type === ActorType.USER
        ? [...userGroupMembers.values()].filter((row) => row.userId === member.id).map((row) => row.groupId)
        : [...identityGroupMembers.values()].filter((row) => row.identityId === member.id).map((row) => row.groupId)
    );
    const column = member.type === ActorType.USER ? "actorUserId" : "actorIdentityId";
    const reached = new Map<string, boolean>();
    [...memberships.values()].forEach((row) => {
      if (row.scope !== AccessScope.Project || !row.scopeProjectId) return;
      const isDirect = row[column] === member.id;
      if (!isDirect && !(row.actorGroupId && groupIds.has(row.actorGroupId))) return;
      reached.set(row.scopeProjectId, Boolean(reached.get(row.scopeProjectId)) || isDirect);
    });
    return reached;
  });
  const projectCache = new InMemoryProjectCache();
  const { orgPermissionService } = buildOrganizations(accessControl);
  const projectPermissionService = new ProjectPermissionService(
    projectStore,
    projectCache,
    accessControl.actorGrantsService,
    accessControl.roleService,
    accessControl.groupService,
    projectRoles,
    new ActorContextMemo(),
    onProjectAccess
  );
  const projectResourcePermissionService = new ProjectResourcePermissionService(
    projectPermissionService,
    orgPermissionService,
    accessControl.actorGrantsService
  );
  const notModeled = async () => {
    throw new Error("Project identity counts are not modeled in memory");
  };
  const transactionRunner = new InMemoryTransactionRunner<TProjectsStores>(
    { snapshot: () => projectStore.snapshot(), restore: (s) => projectStore.restoreSnapshot(s) },
    (locks) => ({
      projectStore,
      projectIdentityStore: {
        countProjectIdentities: notModeled,
        countProjectIdentitiesByKind: notModeled,
        getProjectIdentityOwnershipBreakdown: notModeled
      },
      locks
    })
  );
  const projectsService = new ProjectsService(
    projectStore,
    {
      countProjectIdentities: notModeled,
      countProjectIdentitiesByKind: notModeled,
      getProjectIdentityOwnershipBreakdown: notModeled
    },
    transactionRunner
  );
  return {
    ...accessControl,
    projectsService,
    projectsTransactionRunner: transactionRunner,
    projectStore,
    projectCache,
    orgPermissionService,
    projectPermissionService,
    projectResourcePermissionService
  };
};
