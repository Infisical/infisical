import type { TActorContext } from "@app/domains/lib/actor-context";
import { FakeActorAuditConfig } from "@app/domains/lib/actor-context/testing/fake-actor-audit-config";
import type { TPrincipal } from "@app/lib/auth/principal";

import { TApprovalSlackDecisionLegacyPorts } from "../services/dependencies";

export class FakeApprovalSlackDecisionPorts implements TApprovalSlackDecisionLegacyPorts {
  readonly auditLogs: Parameters<TApprovalSlackDecisionLegacyPorts["recordReviewAuditLog"]>[0][] = [];

  readonly actorContextService = {
    forPrincipal: async ({ principal, orgId }: { principal: TPrincipal; orgId: string }) =>
      ({
        principal,
        org: { id: orgId, rootOrgId: orgId, parentOrgId: orgId },
        audit: new FakeActorAuditConfig()
      }) as unknown as TActorContext
  };

  recordReviewAuditLog: TApprovalSlackDecisionLegacyPorts["recordReviewAuditLog"] = async (input) => {
    this.auditLogs.push(input);
  };
}
