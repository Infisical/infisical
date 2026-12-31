import { ProjectType } from "@app/db/schemas";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { TActorInput } from "@app/lib/types";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import { TSecretScanningProjectResolverFactory } from "./secret-scanning-project-resolver";

type TSecretScanningInstanceServiceDeps = {
  projectDAL: Pick<TProjectDALFactory, "find">;
  orgPermissionService: TOrgPermissionService;
  secretScanningProjectResolver: Pick<TSecretScanningProjectResolverFactory, "resolve">;
};

export type TSecretScanningInstanceServiceFactory = ReturnType<typeof secretScanningInstanceServiceFactory>;

export const secretScanningInstanceServiceFactory = ({
  projectDAL,
  orgPermissionService,
  secretScanningProjectResolver
}: TSecretScanningInstanceServiceDeps) => {
  // Token validation only checks membership, so this is what enforces org access rules before anything is read or
  // lazily created.
  const $assertOrgAccess = async ({ actor }: TActorInput) => {
    await orgPermissionService.getOrgPermission({ actor });
  };

  const resolveActiveProjectId = async ({ actor }: TActorInput) => {
    await $assertOrgAccess({ actor });
    return secretScanningProjectResolver.resolve(actor.org.id);
  };

  const getInstanceState = async ({ actor }: TActorInput) => {
    await $assertOrgAccess({ actor });
    const actorOrgId = actor.org.id;

    // Newest first, matching the resolver: the newest project is the active one.
    const projects = await projectDAL.find(
      { orgId: actorOrgId, type: ProjectType.SecretScanning },
      { sort: [["createdAt", "desc"]] }
    );

    return {
      activeProjectId: projects.length ? projects[0].id : null,
      projects: projects.map((p) => ({
        id: p.id,
        name: p.name,
        slug: p.slug,
        createdAt: p.createdAt
      })),
      isMultiInstance: projects.length > 1
    };
  };

  return {
    resolveActiveProjectId,
    getInstanceState
  };
};
