import { OrgMembershipStatus } from "@app/db/schemas";
import { TAccessBundlePermissionService } from "@app/domains/agent-vault/agent-vault/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import { ProjectPermissionAgentVaultSessionActions } from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ForbiddenRequestError } from "@app/lib/errors";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TOnBehalfOfUser } from "../agent-vault-session/agent-vault-session-types";
import {
  agentVaultSessionSubject,
  agentVaultUserPrincipal,
  getAgentVaultReachability,
  intersectReach,
  REACHES_NOTHING,
  TAgentVaultPermission,
  TAgentVaultReach,
  TAgentVaultReachDep
} from "../agent-vault/agent-vault-permission";
import { TAgentVaultDelegationDALFactory } from "./agent-vault-delegation-dal";

export type TOnBehalfOfDeps = {
  agentVaultDelegationDAL: Pick<TAgentVaultDelegationDALFactory, "findForIdentity" | "coversUser">;
  userDAL: Pick<TUserDALFactory, "findOne">;
  orgDAL: Pick<TOrgDALFactory, "findEffectiveOrgMembership">;
  accessBundlePermissionService: Pick<TAccessBundlePermissionService, "getAgentVaultPermission">;
  actorContextService: Pick<TActorContextService, "forPrincipal">;
  agentVaultReachDAL: TAgentVaultReachDep;
};

// Nothing at all: no bundle, service or skill. A caller who reaches nothing never gets as far as looking a user up.
export const reachesNothing = (reach: TAgentVaultReach) =>
  reach.accessBundleIds?.length === 0 && reach.serviceIds?.length === 0 && reach.skillIds?.length === 0;

export const findCallerDelegation = async (
  { agentVaultDelegationDAL }: Pick<TOnBehalfOfDeps, "agentVaultDelegationDAL">,
  { projectId, ctx }: { projectId: string; ctx: TActorContext }
) => {
  if (ctx.principal.type !== ActorType.IDENTITY) {
    throw new BadRequestError({ message: "Only a machine identity can start a session on behalf of a user" });
  }

  const delegation = await agentVaultDelegationDAL.findForIdentity({ projectId, identityId: ctx.principal.id });
  if (!delegation) {
    throw new ForbiddenRequestError({
      message:
        "This machine identity isn't allowed to start sessions on behalf of users. An Agent Vault admin can allow it by setting its delegation under Access Control."
    });
  }
  return delegation;
};

// A user who doesn't exist reads exactly like one the delegation doesn't cover.
export const resolveOnBehalfOfUser = async (
  {
    agentVaultDelegationDAL,
    userDAL,
    orgDAL,
    accessBundlePermissionService,
    actorContextService,
    agentVaultReachDAL
  }: TOnBehalfOfDeps,
  {
    projectId,
    ctx,
    onBehalfOf,
    delegation
  }: {
    projectId: string;
    ctx: TActorContext;
    onBehalfOf: TOnBehalfOfUser;
    delegation: Awaited<ReturnType<typeof findCallerDelegation>>;
  }
) => {
  const identifier = onBehalfOf.userId ?? onBehalfOf.userEmail ?? "";
  const notCovered = () =>
    new ForbiddenRequestError({
      message: `This machine identity can't start sessions on behalf of '${identifier}'. Check the user's ID or email, or ask an Agent Vault admin to add them to the identity's delegation.`
    });

  const user = await userDAL.findOne(
    onBehalfOf.userId ? { id: onBehalfOf.userId, isGhost: false } : { username: onBehalfOf.userEmail, isGhost: false }
  );
  if (!user) throw notCovered();

  // Resolve refuses a session whose actor isn't an active, accepted org member, so mint does too.
  const orgMembership = await orgDAL.findEffectiveOrgMembership({
    actorType: ActorType.USER,
    actorId: user.id,
    orgId: ctx.org.id,
    status: OrgMembershipStatus.Accepted
  });
  if (!orgMembership?.isActive) throw notCovered();

  if (!(await agentVaultDelegationDAL.coversUser({ delegation, userId: user.id }))) throw notCovered();

  // The user's own roles decide what they reach, not the delegate's.
  let reachability: Awaited<ReturnType<typeof getAgentVaultReachability>>;
  try {
    const userCtx = await actorContextService.forPrincipal({
      principal: agentVaultUserPrincipal(user, user.id),
      orgId: ctx.org.id
    });
    reachability = await getAgentVaultReachability(
      { accessBundlePermissionService, agentVaultReachDAL },
      { projectId, ctx: userCtx }
    );
  } catch (error) {
    if (error instanceof PermissionDeniedError && error.name === "ProjectMembershipNotFound") {
      throw new BadRequestError({
        message: `'${identifier}' doesn't have access to this Agent Vault project, so no session can be started on their behalf. An Agent Vault admin can add them under Access Control.`
      });
    }
    throw error;
  }
  // Read on their own sessions, the check resolve repeats: the identity starts the session, so the user only needs a
  // live Agent Vault role. Not thrown through CASL: the denial would be recorded against the identity making the request.
  if (
    !reachability.permission.can({
      action: ProjectPermissionAgentVaultSessionActions.Read,
      ...agentVaultSessionSubject(user.id)
    })
  ) {
    throw new ForbiddenRequestError({
      message: `'${identifier}' doesn't have an active Agent Vault role, so no session can be started on their behalf. An Agent Vault admin can give them one under Access Control.`
    });
  }

  const { accessBundleIds, serviceIds, skillIds } = reachability;
  const reach: TAgentVaultReach = { accessBundleIds, serviceIds, skillIds };
  return { user, identifier, reach, permission: reachability.permission };
};

// What a session on the user's behalf could use: what both the user and the caller reach. Like minting that session, it
// checks the delegation and then the caller's own reach before it looks the user up, so a caller that reaches nothing
// learns nothing about who is in the org. The lists that offer what such a session accepts share it.
export const findOnBehalfOfListScope = async (
  deps: TOnBehalfOfDeps,
  {
    projectId,
    ctx,
    onBehalfOf,
    callerReach
  }: {
    projectId: string;
    ctx: TActorContext;
    onBehalfOf: TOnBehalfOfUser;
    callerReach: TAgentVaultReach;
  }
): Promise<{
  reach: TAgentVaultReach;
  owner: { userId: string } | null;
  // The user's permission, whose denies the session's lists also leave out, as mint does.
  userPermission: TAgentVaultPermission["permission"] | null;
}> => {
  const delegation = await findCallerDelegation(deps, { projectId, ctx });
  if (reachesNothing(callerReach)) {
    return { reach: REACHES_NOTHING, owner: null, userPermission: null };
  }

  const {
    user,
    reach: userReach,
    permission: userPermission
  } = await resolveOnBehalfOfUser(deps, { projectId, ctx, onBehalfOf, delegation });
  return { reach: intersectReach(userReach, callerReach), owner: { userId: user.id }, userPermission };
};
