import type { TAgentVaultReach } from "@app/domains/agent-vault/agent-vault/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { delegatedOauthOf, TUserPrincipal } from "@app/lib/auth/principal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import type { TAgentVaultServiceDALFactory } from "../agent-vault-access-bundle/agent-vault-service-dal";
import type { TAgentVaultSkillBundleDALFactory } from "../agent-vault-skill/agent-vault-skill-bundle-dal";

export type TAgentVaultGrantActor = {
  type: ActorType.USER | ActorType.IDENTITY;
  id: string;
};

export type TAgentVaultServiceReach = Pick<TAgentVaultReach, "accessBundleIds" | "grantedServiceIds">;
export type TAgentVaultSkillReach = Pick<TAgentVaultReach, "accessBundleIds" | "grantedSkillIds">;

// A reach of nothing at all, for a caller that may name nothing: the bundles' and grants' empty lists rather than null.
export const AGENT_VAULT_EMPTY_REACH: TAgentVaultReach = {
  accessBundleIds: [],
  grantedServiceIds: [],
  grantedSkillIds: []
};

// Whether the reach holds no bundle and no service or skill grant: an empty reach, not an admin's (null).
export const reachesNothing = (reach: TAgentVaultReach) =>
  reach.accessBundleIds?.length === 0 && !reach.grantedServiceIds?.length && !reach.grantedSkillIds?.length;

const union = (a: string[], b: string[] | null) => [...new Set([...a, ...(b ?? [])])];

// The services a session can name: every project service when every bundle is reached (null), otherwise those in a
// reached bundle and those granted on the service itself. Session creation checks names against it and the services
// list scopes itself to it, so the list offers exactly the services a session accepts.
export const serviceIdsReachedThrough = async (
  agentVaultServiceDAL: Pick<TAgentVaultServiceDALFactory, "findIdsInBundles">,
  { accessBundleIds, grantedServiceIds }: TAgentVaultServiceReach
): Promise<string[] | null> =>
  accessBundleIds === null
    ? null
    : union(await agentVaultServiceDAL.findIdsInBundles(accessBundleIds), grantedServiceIds);

// The skills a session can name, the same rule as its services: every project skill when every bundle is reached (null),
// otherwise those in a reached bundle and those granted on the skill itself. Session creation checks names against it and
// the skills list scopes itself to it.
export const skillIdsReachedThrough = async (
  agentVaultSkillBundleDAL: Pick<TAgentVaultSkillBundleDALFactory, "findSkillIdsInBundles">,
  { accessBundleIds, grantedSkillIds }: TAgentVaultSkillReach
): Promise<string[] | null> =>
  accessBundleIds === null
    ? null
    : union(await agentVaultSkillBundleDAL.findSkillIdsInBundles(accessBundleIds), grantedSkillIds);

// Only what the actor holds a grant on, the bundles and the services and skills themselves, leaving out what an admin
// reaches through their role.
export const heldReachOf = (reachability: {
  grantedAccessBundleIds: string[];
  heldServiceIds: string[];
  heldSkillIds: string[];
}): TAgentVaultReach => ({
  accessBundleIds: reachability.grantedAccessBundleIds,
  grantedServiceIds: reachability.heldServiceIds,
  grantedSkillIds: reachability.heldSkillIds
});

export const agentVaultUserPrincipal = (
  user: { id: string; username: string; email?: string | null; superAdmin?: boolean | null } | undefined,
  userId: string
): TUserPrincipal => ({
  type: ActorType.USER,
  id: userId,
  username: user?.username ?? "",
  email: user?.email ?? null,
  authMethod: null,
  isSuperAdmin: Boolean(user?.superAdmin)
});

// For checking another actor's access (session owner, user an identity acts for, member a delegation covers).
// Carries the requester's delegated OAuth scopes but never its assumed privilege, and no auth method (the session
// row stores none). A caller that already read the machine identity passes it as `identity` (null when there is none)
// to save the read here.
export const agentVaultActorContext = async (
  {
    actorContextService,
    userDAL,
    machineIdentityService
  }: {
    actorContextService: Pick<TActorContextService, "forPrincipal">;
    userDAL: Pick<TUserDALFactory, "findById">;
    machineIdentityService: Pick<TIdentityService, "findById">;
  },
  {
    actor,
    orgId,
    requester,
    identity: loadedIdentity
  }: {
    actor: TAgentVaultGrantActor;
    orgId: string;
    requester?: TActorContext;
    identity?: { name: string } | null;
  }
): Promise<TActorContext> => {
  const oauth = delegatedOauthOf(requester?.principal);
  if (actor.type === ActorType.USER) {
    const user = await userDAL.findById(actor.id);
    return actorContextService.forPrincipal({
      principal: { ...agentVaultUserPrincipal(user, actor.id), oauth },
      orgId
    });
  }
  const identity = loadedIdentity === undefined ? await machineIdentityService.findById(actor.id) : loadedIdentity;
  return actorContextService.forPrincipal({
    principal: { type: ActorType.IDENTITY, id: actor.id, name: identity?.name ?? "", isInstanceAdmin: false, oauth },
    orgId
  });
};
