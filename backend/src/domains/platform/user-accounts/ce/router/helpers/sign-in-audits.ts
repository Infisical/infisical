import { TActorContext } from "@app/domains/lib/actor-context";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import { logger } from "@app/lib/logger";
import { getUserAgentType } from "@app/server/plugins/audit-log";

import type { TSignInAudit } from "../../services/sign-in/sign-in-audit";

export type TSignInAuditDeps = {
  auditLogRecorderService: TAuditLogRecorderService;
  // The audit-capable builder, which exists only once the server's services do.
  actorContextService: Pick<TActorContextService<TActorContext>, "forPrincipal" | "system">;
};

// A sign-in has no request actor yet, so each audit is recorded on a context built for the org it names. Recording
// never fails the sign-in, as legacy createAuditLog didn't.
export const recordSignInAudits = async (
  { auditLogRecorderService, actorContextService }: TSignInAuditDeps,
  audits: TSignInAudit[]
) => {
  // In order: an admin reads a bypass before the org selection it allowed.
  await audits.reduce(async (previous, audit) => {
    await previous;
    try {
      const actor = audit.principal
        ? await actorContextService.forPrincipal({ principal: audit.principal, orgId: audit.orgId })
        : await actorContextService.system({ orgId: audit.orgId });
      await auditLogRecorderService.record(actor, {
        event: audit.event,
        actor: audit.actor,
        ipAddress: audit.ipAddress,
        userAgent: audit.userAgent,
        userAgentType: getUserAgentType(audit.userAgent)
      });
    } catch (error) {
      logger.error(error, `sign-in: failed to record audit log [event=${audit.event.type}] [orgId=${audit.orgId}]`);
    }
  }, Promise.resolve());
};
