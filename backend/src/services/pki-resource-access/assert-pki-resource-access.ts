import {
  PKI_RESOURCE_PERMISSION_SUB,
  PkiResourcePermissionActions,
  PkiResourcePermissionSet,
  TPkiManagedResourceType,
  TPkiResourcePermissionService
} from "@app/domains/certificates/cert-manager/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import type { ProjectResourcePermission } from "@app/domains/platform/projects/ce/module";

import { PKI_RESOURCE_LABELS } from "./pki-resource-access-types";

type TRoleGatedAction = Exclude<PkiResourcePermissionActions, PkiResourcePermissionActions.Read>;

const REQUIRED_ROLE: Record<TRoleGatedAction, string> = {
  [PkiResourcePermissionActions.Edit]: "Operator or Admin",
  [PkiResourcePermissionActions.Delete]: "Admin",
  [PkiResourcePermissionActions.ManageDeleteProtection]: "Admin",
  [PkiResourcePermissionActions.ManageAccess]: "Admin"
};

const ACTION_PHRASE: Record<TRoleGatedAction, string> = {
  [PkiResourcePermissionActions.Edit]: "change it",
  [PkiResourcePermissionActions.Delete]: "delete it",
  [PkiResourcePermissionActions.ManageDeleteProtection]: "change its delete protection",
  [PkiResourcePermissionActions.ManageAccess]: "manage who has access to it"
};

export const pkiResourceDeniedMessage = ({
  resourceType,
  resourceName,
  action
}: {
  resourceType: TPkiManagedResourceType;
  resourceName?: string;
  action: PkiResourcePermissionActions;
}) => {
  const label = PKI_RESOURCE_LABELS[resourceType].singular;
  const target = resourceName ? `${label} '${resourceName}'` : `this ${label}`;
  if (action === PkiResourcePermissionActions.Read) {
    return `You need to be a member of Certificate Manager to view ${target}. A Product Admin can add you under Access Control.`;
  }
  return `You need ${REQUIRED_ROLE[action]} access on ${target} to ${ACTION_PHRASE[action]}. An Admin of this ${label} can grant it under Manage Access, and a Product Admin can use Get admin access to become one.`;
};

export const assertPkiResourcePermission = (
  permission: ProjectResourcePermission<PkiResourcePermissionSet>,
  {
    resourceType,
    resourceName,
    action,
    deniedMessage
  }: {
    resourceType: TPkiManagedResourceType;
    resourceName?: string;
    action: PkiResourcePermissionActions;
    deniedMessage?: string;
  }
) => {
  const subject = PKI_RESOURCE_PERMISSION_SUB[resourceType];
  if (deniedMessage) {
    if (permission.can({ action, subject })) return;
    const err = new PermissionDeniedError({ denial: { action, subject, matchedRules: [] } });
    err.message = deniedMessage;
    throw err;
  }
  try {
    permission.assert({ action, subject });
  } catch (err) {
    if (err instanceof PermissionDeniedError && !err.isBoundaryRefusal) {
      err.message = pkiResourceDeniedMessage({ resourceType, resourceName, action });
    }
    throw err;
  }
};

export const assertPkiResourceAccess = async ({
  pkiResourcePermissionService,
  actor,
  projectId,
  resourceType,
  resourceId,
  resourceName,
  action,
  deniedMessage
}: {
  pkiResourcePermissionService: TPkiResourcePermissionService;
  actor: TActorContext;
  projectId: string;
  resourceType: TPkiManagedResourceType;
  resourceId: string;
  resourceName?: string;
  action: PkiResourcePermissionActions;
  deniedMessage?: string;
}) => {
  const resourcePermission = await pkiResourcePermissionService.getResourcePermission(
    { actor, projectId, resourceType, resourceId },
    action === PkiResourcePermissionActions.Read ? undefined : { readFrom: ReadFrom.Primary }
  );
  assertPkiResourcePermission(resourcePermission, { resourceType, resourceName, action, deniedMessage });
};
