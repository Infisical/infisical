import { randomUUID } from "node:crypto";

import {
  actorContext,
  actorOrg,
  identityPrincipal,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";

import { TApprovalActor } from "../services/dependencies";

// A signed-in user acting in one org. oauthScopes narrows it the way a scoped OAuth application token does.
export const approvalUser = ({
  orgId,
  id = randomUUID(),
  oauthScopes
}: {
  orgId: string;
  id?: string;
  oauthScopes?: string[];
}): TApprovalActor => ({
  ...actorContext({
    principal: userPrincipal({ id, ...(oauthScopes ? { oauth: { clientId: "client", scopes: oauthScopes } } : {}) }),
    org: actorOrg({ id: orgId })
  }),
  id,
  type: ActorType.USER,
  orgId,
  authMethod: AuthMethod.EMAIL
});

export const approvalIdentity = ({ orgId, id = randomUUID() }: { orgId: string; id?: string }): TApprovalActor => ({
  ...actorContext({ principal: identityPrincipal({ id }), org: actorOrg({ id: orgId }) }),
  id,
  type: ActorType.IDENTITY,
  orgId,
  authMethod: null
});
