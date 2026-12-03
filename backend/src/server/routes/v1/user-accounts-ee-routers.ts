import { registerUserGroupMemberRouter, TDomains } from "@app/domains/domains";
import { domainTelemetryRecorder } from "@app/server/lib/telemetry";

// Mounts User Accounts' EE routers under /api/v1, recording audit logs through the Audit Log domain and sending telemetry through the legacy telemetry service.
export const registerUserAccountsEeRouters = async (server: FastifyZodProvider, domains: TDomains) => {
  await server.register(registerUserGroupMemberRouter, {
    prefix: "/groups",
    userGroupMembershipService: domains.userAccountsEe.userGroupMembershipService,
    auditLogRecorderService: domains.auditLog.auditLogRecorderService,
    telemetry: domainTelemetryRecorder(() => server.services.telemetry)
  });
};
