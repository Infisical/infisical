import type { TActorContext, TActorContextBase } from "@app/domains/lib/actor-context";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { delegatedOauthOf } from "@app/lib/auth/principal";

import { TProjectPrivilegeLookupStore } from "../dependencies";

export type TPrivilegeTarget = { type: ActorType.USER | ActorType.IDENTITY; id: string };

// The context a member's own permission is built from. The requester's delegated OAuth scopes carry over; for a user
// target so does the requester's sign-in method, which is checked against the org's sign-in policy. Same org, so the
// requester's audit configuration holds for the member's context.
export const memberActorContext = async (
  actorContextService: TActorContextService<TActorContextBase>,
  projectPrivilegeLookupStore: TProjectPrivilegeLookupStore,
  { requester, target }: { requester: TActorContext; target: TPrivilegeTarget }
): Promise<{ actor: TActorContext; userEmail?: string }> => {
  if (requester.principal.type === target.type && requester.principal.id === target.id) {
    const userEmail =
      requester.principal.type === ActorType.USER ? (requester.principal.email ?? undefined) : undefined;
    return { actor: requester, userEmail };
  }
  const orgId = requester.org.id;
  const oauth = delegatedOauthOf(requester.principal);
  if (target.type === ActorType.USER) {
    const user = await projectPrivilegeLookupStore.findUser(target.id);
    const authMethod = requester.principal.type === ActorType.USER ? requester.principal.authMethod : null;
    const principal = {
      type: ActorType.USER as const,
      id: target.id,
      username: user?.username ?? "",
      email: user?.email ?? null,
      authMethod: authMethod ?? null,
      isSuperAdmin: Boolean(user?.superAdmin),
      oauth
    };
    const actor = authMethod
      ? await actorContextService.forSession({ principal, orgId })
      : await actorContextService.forPrincipal({ principal, orgId });
    return { actor: { ...actor, audit: requester.audit }, userEmail: user?.email ?? undefined };
  }
  const identity = await projectPrivilegeLookupStore.findIdentity(target.id);
  const actor = await actorContextService.forPrincipal({
    principal: { type: ActorType.IDENTITY, id: target.id, name: identity?.name ?? "", isInstanceAdmin: false, oauth },
    orgId
  });
  return { actor: { ...actor, audit: requester.audit } };
};
