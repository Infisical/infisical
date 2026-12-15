import { ProjectType } from "@app/db/schemas";
import {
  PKI_RESOURCE_PERMISSION_SUB,
  PkiResourcePermissionActions,
  TPkiManagedResourceType,
  TPkiResourcePermissionService
} from "@app/domains/certificates/cert-manager/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import { ForbiddenRequestError } from "@app/lib/errors";

export const assertPkiResourceAccess = async ({
  pkiResourcePermissionService,
  projectPermissionService,
  actor,
  projectId,
  resourceType,
  resourceId,
  action,
  deniedMessage,
  legacyFallback
}: {
  pkiResourcePermissionService?: TPkiResourcePermissionService;
  projectPermissionService: TProjectPermissionService;
  actor: TActorContext;
  projectId: string;
  resourceType: TPkiManagedResourceType;
  resourceId: string;
  action: PkiResourcePermissionActions;
  deniedMessage?: string;
  legacyFallback: (permission: Awaited<ReturnType<TProjectPermissionService["getProjectPermission"]>>) => void;
}) => {
  if (pkiResourcePermissionService) {
    const subject = PKI_RESOURCE_PERMISSION_SUB[resourceType];
    const resourcePermission = await pkiResourcePermissionService.getResourcePermission(
      { actor, projectId, resourceType, resourceId },
      action === PkiResourcePermissionActions.Read ? undefined : { readFrom: ReadFrom.Primary }
    );
    if (deniedMessage && !resourcePermission.can({ action, subject })) {
      throw new ForbiddenRequestError({ message: deniedMessage });
    }
    resourcePermission.assert({ action, subject });
    return;
  }

  const permission = await projectPermissionService.getProjectPermission({
    actor,
    projectId,
    type: ProjectType.CertificateManager
  });
  legacyFallback(permission);
};
