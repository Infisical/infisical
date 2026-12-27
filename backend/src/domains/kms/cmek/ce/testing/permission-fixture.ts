import { randomUUID } from "node:crypto";

import { ProjectType } from "@app/db/schemas";
import { ActorGrants, RuleIdentity, RuleSet } from "@app/domains/platform/access-control/ce/module";
import { userPrincipal } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import {
  Project,
  ProjectPermission,
  ProjectPermissionCmekActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

// Every built-in role that may use a key holds several actions at once, so telling them apart takes a custom one.
export const permissionAllowing = (...actions: ProjectPermissionCmekActions[]): ProjectPermission => {
  const principal = userPrincipal();
  const projectId = randomUUID();
  return ProjectPermission.build({
    rules: RuleSet.of(actions.map((action) => ({ action: [action], subject: ProjectPermissionSub.Cmek }))),
    project: Project.restore({
      id: projectId,
      name: projectId,
      slug: projectId,
      orgId: randomUUID(),
      type: ProjectType.KMS
    }),
    grants: ActorGrants.empty(),
    principal,
    identity: RuleIdentity.create({ id: principal.id, username: "", metadata: {} }),
    usesNewPrivilegeSystem: true
  });
};
