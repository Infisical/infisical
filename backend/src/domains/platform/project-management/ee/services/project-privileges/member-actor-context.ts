import type { TActorContext, TActorContextBase, TPrincipalActor } from "@app/domains/lib/actor-context";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { delegatedOauthOf } from "@app/lib/auth/principal";

import { TPrivilegeIdentityReader, TProjectPrivilegeLookupStore } from "../dependencies";

// Context for the member's own permission. Keeps the requester's delegated OAuth scopes and, for a user target, its
// sign-in method (the org's sign-in policy checks it). Same org, so the requester's audit config still applies.
export const memberActorContext = async (
  actorContextService: TActorContextService<TActorContextBase>,
  projectPrivilegeLookupStore: TProjectPrivilegeLookupStore,
  identityReader: TPrivilegeIdentityReader,
  { requester, target }: { requester: TActorContext; target: TPrincipalActor }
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
  const identity = await identityReader.findById(target.id);
  const actor = await actorContextService.forPrincipal({
    principal: { type: ActorType.IDENTITY, id: target.id, name: identity?.name ?? "", isInstanceAdmin: false, oauth },
    orgId
  });
  return { actor: { ...actor, audit: requester.audit } };
};
