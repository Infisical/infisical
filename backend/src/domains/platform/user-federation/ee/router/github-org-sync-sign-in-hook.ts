import { FastifyRequest } from "fastify";

import { TActorContext } from "@app/domains/lib/actor-context";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import type { TGithubOrgSyncHook } from "@app/domains/platform/user-accounts/ce/module";
import { logger } from "@app/lib/logger";

import type { TGithubOrgSyncReport, TGithubOrgSyncService } from "../services/github-org-sync/service";
import { githubOrgSyncChangesOf } from "../services/github-org-sync/sync-changes";
import { recordGithubOrgSyncAudits } from "./helpers/github-org-sync-audits";

export type TGithubOrgSyncSignInHookDeps = {
  githubOrgSyncService: Pick<TGithubOrgSyncService, "syncUserGroups">;
  auditLogRecorderService: TAuditLogRecorderService;
  // The audit-capable builder, which exists only once the server's services do.
  actorContextService: Pick<TActorContextService<TActorContext>, "forPrincipal">;
};

// The team sync User Accounts' select-organization route runs after a GitHub sign-in. The request has no org yet, so
// the changes are audited on a context built for the org the user picked, with the request's actor and address.
export const githubOrgSyncSignInHook = ({
  githubOrgSyncService,
  auditLogRecorderService,
  actorContextService
}: TGithubOrgSyncSignInHookDeps): TGithubOrgSyncHook => {
  const audit = async (req: FastifyRequest, orgId: string, report: TGithubOrgSyncReport | null) => {
    if (!report?.changes.length) return;
    try {
      const actor = await actorContextService.forPrincipal({ principal: req.actor.principal, orgId });
      const { actor: auditActor, ipAddress, userAgent, userAgentType } = req.auditLogInfo;
      await recordGithubOrgSyncAudits(auditLogRecorderService, actor, {
        report,
        syncTrigger: "login",
        source: { actor: auditActor, ipAddress, userAgent, userAgentType }
      });
    } catch (error) {
      logger.error(error, `GitHub org sync: failed to record audit logs [orgId=${orgId}]`);
    }
  };

  return {
    syncUserGroups: async (req, input) => {
      let report;
      try {
        report = await githubOrgSyncService.syncUserGroups(input);
      } catch (error) {
        await audit(req, input.orgId, githubOrgSyncChangesOf(error));
        throw error;
      }
      await audit(req, input.orgId, report);
    }
  };
};
