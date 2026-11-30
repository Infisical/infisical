import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { delegatedOauthOf } from "@app/lib/auth/principal";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";

import { TProjectPrivilegeLookupStore } from "../dependencies";

export type TPrivilegeTarget = { type: ActorType.USER | ActorType.IDENTITY; id: string };

// The context a member's own permission is built from. The requester's delegated OAuth scopes carry over; for a user
// target so does the requester's sign-in method, which is checked against the org's sign-in policy.
export const memberActorContext = async (
  actorContextService: Pick<TActorContextService, "forPrincipal" | "forSession">,
  lookupStore: Pick<TProjectPrivilegeLookupStore, "findUser" | "findIdentity">,
  { requester, target }: { requester: TActorContext; target: TPrivilegeTarget }
): Promise<TActorContext> => {
  if (requester.principal.type === target.type && requester.principal.id === target.id) return requester;
  const orgId = requester.org.id;
  const oauth = delegatedOauthOf(requester.principal);
  if (target.type === ActorType.USER) {
    const user = await requestMemoize(`${requestMemoKeys.userFindById(target.id)}:privilege-profile`, () =>
      lookupStore.findUser(target.id)
    );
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
    return authMethod
      ? actorContextService.forSession({ principal, orgId })
      : actorContextService.forPrincipal({ principal, orgId });
  }
  const identity = await lookupStore.findIdentity(target.id);
  return actorContextService.forPrincipal({
    principal: { type: ActorType.IDENTITY, id: target.id, name: identity?.name ?? "", isInstanceAdmin: false, oauth },
    orgId
  });
};
