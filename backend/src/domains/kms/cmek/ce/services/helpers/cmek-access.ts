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

type TKeyPermissionInput = { key: Cmek; actor: TActorContext };

type TKeyActionInput = TKeyPermissionInput & {
  action: ProjectPermissionCmekActions;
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
  { key, actor }: TKeyPermissionInput
): Promise<{ projectId: string; permission: ProjectPermission }> => {
  const projectId = key.assertCustomerManaged();
  const permission = await kmsPermissionService.getKmsPermission({ actor, projectId });
  return { projectId, permission };
};

// The permission comes first, so only an actor allowed to use the key learns that it is disabled.
export const authorizeKeyAction = async (
  kmsPermissionService: TKmsPermissionService,
  { key, actor, action, mustBeEnabled = false }: TKeyActionInput
): Promise<{ projectId: string; permission: ProjectPermission }> => {
  const access = await getKeyPermission(kmsPermissionService, { key, actor });
  access.permission.assert({ action, subject: ProjectPermissionSub.Cmek });
  if (mustBeEnabled) key.assertEnabled();
  return access;
};
