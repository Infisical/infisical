import {
  PKI_RESOURCE_PERMISSION_SUB,
  PkiResourcePermissionActions,
  TPkiManagedResourceType,
  TPkiResourcePermissionService
} from "@app/domains/certificates/cert-manager/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { PermissionDeniedError } from "@app/domains/lib/errors";

export const assertPkiResourceAccess = async ({
  pkiResourcePermissionService,
  actor,
  projectId,
  resourceType,
  resourceId,
  action,
  deniedMessage
}: {
  pkiResourcePermissionService: TPkiResourcePermissionService;
  actor: TActorContext;
  projectId: string;
  resourceType: TPkiManagedResourceType;
  resourceId: string;
  action: PkiResourcePermissionActions;
  deniedMessage?: string;
}) => {
  const subject = PKI_RESOURCE_PERMISSION_SUB[resourceType];
  const resourcePermission = await pkiResourcePermissionService.getResourcePermission(
    { actor, projectId, resourceType, resourceId },
    action === PkiResourcePermissionActions.Read ? undefined : { readFrom: ReadFrom.Primary }
  );
  if (deniedMessage && !resourcePermission.can({ action, subject })) {
    const err = new PermissionDeniedError({
      denial: { action, subject, matchedRules: [] }
    });
    err.message = deniedMessage;
    throw err;
  }
  resourcePermission.assert({ action, subject });
};
