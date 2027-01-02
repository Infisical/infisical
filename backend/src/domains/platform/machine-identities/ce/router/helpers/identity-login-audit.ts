import type { FastifyRequest } from "fastify";

import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { TAuditLogEvent } from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";
import { getUserAgentType } from "@app/server/plugins/audit-log";

import { TIdentityAuthRefusal, TLoginClient } from "../../services/dependencies";
import { TMachineIdentitiesRouterDeps } from "../types";

type TLoginIdentity = { identityId: string; name: string; orgId: string };

type TRefusedLogin = { identityId: string; reasonCode: string; message: string };

export const loginClientOf = (req: FastifyRequest): TLoginClient => ({
  ipAddress: req.realIp,
  userAgent: req.headers["user-agent"]
});

// The audits of a machine identity login, recorded as the identity on its org. A failed audit never fails the login.
export const identityLoginAudit = ({
  auditLogRecorderService,
  actorContextService
}: Pick<TMachineIdentitiesRouterDeps, "auditLogRecorderService" | "actorContextService">) => {
  const record = async (req: FastifyRequest, identity: TLoginIdentity, event: TAuditLogEvent) => {
    // A login carries no token, so the request log line can only name the identity from here.
    req.loginIdentity = { identityId: identity.identityId, orgId: identity.orgId };
    try {
      const ctx = await actorContextService.system({ orgId: identity.orgId });
      const userAgent = req.headers["user-agent"] ?? "";
      await auditLogRecorderService.record(ctx, {
        event,
        actor: { type: ActorType.IDENTITY, metadata: { identityId: identity.identityId, name: identity.name } },
        ipAddress: req.realIp,
        userAgent,
        userAgentType: getUserAgentType(userAgent)
      });
    } catch (error) {
      logger.error(
        error,
        `identity login: failed to record audit log [event=${event.type}] [identityId=${identity.identityId}]`
      );
    }
  };

  return {
    succeeded: record,
    // Only a refusal that names the identity and its org is audited; the rest have no org to record it in.
    async refused(req: FastifyRequest, error: unknown, toEvent: (refused: TRefusedLogin) => TAuditLogEvent) {
      if (!(error instanceof AuthenticationRefusedError)) return;
      const details = error.details as TIdentityAuthRefusal | undefined;
      if (!details?.orgId || !details.identityId || !details.identityName) return;
      await record(
        req,
        { identityId: details.identityId, name: details.identityName, orgId: details.orgId },
        toEvent({ identityId: details.identityId, reasonCode: details.reasonCode, message: error.message })
      );
    }
  };
};
