import { randomUUID } from "node:crypto";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { FakeActorAuditConfig } from "@app/domains/lib/actor-context/testing/fake-actor-audit-config";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";

export const pamTestActor = (orgId: string = randomUUID()): TActorContext => ({
  audit: new FakeActorAuditConfig(),
  principal: {
    type: ActorType.USER,
    id: randomUUID(),
    username: "user",
    email: null,
    authMethod: AuthMethod.EMAIL,
    isSuperAdmin: false
  },
  org: {
    id: orgId,
    name: "org",
    rootOrgId: orgId,
    parentOrgId: orgId,
    shouldUseNewPrivilegeSystem: true,
    ssoPolicy: { authEnforced: false, googleSsoAuthEnforced: false, bypassOrgAuthEnabled: false }
  }
});
