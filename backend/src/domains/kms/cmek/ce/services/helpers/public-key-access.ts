import {
  ProjectPermission,
  ProjectPermissionCmekActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

const SIGNING_KEY_ACTIONS = [ProjectPermissionCmekActions.Sign, ProjectPermissionCmekActions.Verify];
const KEM_KEY_ACTIONS = [ProjectPermissionCmekActions.Encapsulate, ProjectPermissionCmekActions.Decapsulate];

// A public key is not secret, and verifying outside Infisical needs it, so anyone who may sign or verify with the
// key can read it and its signing algorithms without being able to list or look up the project's keys.
export const assertCanReadPublicKeyInfo = (
  permission: ProjectPermission,
  { isForKeyEncapsulation }: { isForKeyEncapsulation: boolean }
): void => {
  const canUseKey = (isForKeyEncapsulation ? KEM_KEY_ACTIONS : SIGNING_KEY_ACTIONS).some((action) =>
    permission.can({ action, subject: ProjectPermissionSub.Cmek })
  );
  if (!canUseKey) permission.assert({ action: ProjectPermissionCmekActions.Read, subject: ProjectPermissionSub.Cmek });
};
