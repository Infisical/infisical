import type { TKmsPermissionService } from "@app/domains/kms/kms/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import type { TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import {
  ProjectPermission,
  ProjectPermissionCmekActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

import { Cmek } from "../../models/cmek";

type TFindKeyInput = { keyId: string; actor: TActorContext };

type TKeyPermissionInput = {
  key: Cmek;
  actor: TActorContext;
  // Refuses a disabled key before looking at the actor's permission. Without it the caller decides if and when to.
  mustBeEnabled?: boolean;
};

export const cmekNotFound = (keyId: string) => new EntityNotFoundError({ message: `Key with ID "${keyId}" not found` });

// Reserved and external keys too. Null for another org's key.
export const findKeyInOrg = async (
  kmsKeyService: TKmsKeyService,
  { keyId, actor }: TFindKeyInput,
  options?: TReadOptions
): Promise<Cmek | null> => {
  const details = await kmsKeyService.findKeyById(keyId, options);
  if (!details) return null;
  const key = Cmek.restore(details);
  return key.belongsToOrg(actor.org.id) ? key : null;
};

export const findCmek = async (
  kmsKeyService: TKmsKeyService,
  input: TFindKeyInput,
  options?: TReadOptions
): Promise<Cmek | null> => {
  const key = await findKeyInOrg(kmsKeyService, input, options);
  return key?.isCmek ? key : null;
};

export const requireCmek = async (
  kmsKeyService: TKmsKeyService,
  input: TFindKeyInput,
  options?: TReadOptions
): Promise<Cmek> => {
  const key = await findCmek(kmsKeyService, input, options);
  if (!key) throw cmekNotFound(input.keyId);
  return key;
};

export const getKeyPermission = async (
  kmsPermissionService: TKmsPermissionService,
  { key, actor, mustBeEnabled = false }: TKeyPermissionInput
): Promise<{ projectId: string; permission: ProjectPermission }> => {
  const projectId = key.assertCustomerManaged();
  if (mustBeEnabled) key.assertEnabled();
  const permission = await kmsPermissionService.getKmsPermission({ actor, projectId });
  return { projectId, permission };
};

export const authorizeKeyAction = async (
  kmsPermissionService: TKmsPermissionService,
  { action, ...input }: TKeyPermissionInput & { action: ProjectPermissionCmekActions }
): Promise<{ projectId: string; permission: ProjectPermission }> => {
  const access = await getKeyPermission(kmsPermissionService, input);
  access.permission.assert({ action, subject: ProjectPermissionSub.Cmek });
  return access;
};
