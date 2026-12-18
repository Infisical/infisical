import { ProjectType, ProjectVersion } from "@app/db/schemas";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TProjectsService } from "@app/domains/platform/projects/ce/module";

export type TSecretManagerIdentityCountDeps = {
  projectsService: Pick<TProjectsService, "listOrgProjects">;
  membershipService: Pick<TMembershipService, "countIdentitiesInProjects">;
};

// Machine identities in the org's live V3 Secrets Management projects through an active membership, directly or
// through a group. Not the secret identities meter, which also counts users and the org's sub-orgs.
export const countSecretManagerProjectIdentities = async (
  { projectsService, membershipService }: TSecretManagerIdentityCountDeps,
  orgId: string
): Promise<number> => {
  const { projects } = await projectsService.listOrgProjects(orgId, {});
  const projectIds = projects
    .filter((project) => project.type === ProjectType.SecretManager && project.version === ProjectVersion.V3)
    .map((project) => project.id);
  return membershipService.countIdentitiesInProjects(projectIds);
};
