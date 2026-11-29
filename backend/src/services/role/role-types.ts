import { AccessScopeData } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";

export type TGetUserPermissionDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
};
