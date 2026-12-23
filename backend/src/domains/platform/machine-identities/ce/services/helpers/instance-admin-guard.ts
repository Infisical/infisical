import { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

const INSTANCE_ADMIN_REFUSAL =
  "You are attempting to modify an instance admin identity. This requires elevated instance admin privileges";

export const isInstanceAdminActor = ({ principal }: TActorContext) =>
  (principal.type === ActorType.USER && principal.isSuperAdmin) ||
  (principal.type === ActorType.IDENTITY && principal.isInstanceAdmin);

// Only an instance admin may change an instance admin identity, its auth methods or its credentials.
export const assertMayModifyInstanceAdminIdentity = async (
  instanceConfigService: Pick<TInstanceConfigService, "isInstanceAdminIdentity">,
  actor: TActorContext,
  identityId: string
): Promise<void> => {
  if (isInstanceAdminActor(actor)) return;
  if (await instanceConfigService.isInstanceAdminIdentity(identityId)) {
    throw new PermissionDeniedError({ message: INSTANCE_ADMIN_REFUSAL });
  }
};
