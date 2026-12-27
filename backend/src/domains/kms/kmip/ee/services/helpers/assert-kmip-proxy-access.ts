import { TActorContext } from "@app/domains/lib/actor-context";
import {
  OrgPermissionKmipActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

// A KMIP server's own access token is its authorization, so it needs no org permission. A machine identity acting as a
// KMIP server still needs the deprecated KMIP proxy permission.
export const assertKmipProxyAccess = async (orgPermissionService: TOrgPermissionService, actor: TActorContext) => {
  if (actor.principal.type === ActorType.KMIP_SERVER) return;

  const permission = await orgPermissionService.getOrgPermission({ actor });
  permission.assert({ action: OrgPermissionKmipActions.Proxy, subject: OrgPermissionSubjects.Kmip });
};
