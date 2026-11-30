import { ProjectType } from "@app/db/schemas";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { ActorGrants, RuleIdentity, RuleSet } from "@app/domains/platform/access-control/ce/module";
import { Project, ProjectPermission, TProjectRule } from "@app/domains/platform/projects/ce/module";

import {
  TAccessBundlePermissionService,
  TAgentVaultPermission,
  TGetAccessBundlePermissionInput
} from "../services/dependencies";

// An actor with nothing set is refused as a non-member.
export class FakeAccessBundlePermissionService implements TAccessBundlePermissionService {
  private readonly access = new Map<string, TProjectRule[]>();

  allow({ actorId, projectId, rules }: { actorId: string; projectId: string; rules: TProjectRule[] }): this {
    this.access.set(`${actorId}:${projectId}`, rules);
    return this;
  }

  async getAgentVaultPermission({ actor, projectId }: TGetAccessBundlePermissionInput): Promise<TAgentVaultPermission> {
    const rules = this.access.get(`${actor.principal.id}:${projectId}`);
    if (!rules) {
      throw new PermissionDeniedError({
        name: "ProjectMembershipNotFound",
        message: `You are not a member of this project with ID ${projectId}.`
      });
    }
    const permission = ProjectPermission.build({
      rules: RuleSet.of(rules),
      project: Project.restore({
        id: projectId,
        name: projectId,
        slug: projectId,
        orgId: actor.org.id,
        type: ProjectType.AgentVault
      }),
      grants: ActorGrants.empty(),
      principal: actor.principal,
      identity: RuleIdentity.create({ id: actor.principal.id, username: "", metadata: {} }),
      usesNewPrivilegeSystem: actor.org.shouldUseNewPrivilegeSystem
    });
    return { permission };
  }
}
