import type { TDomains } from "@app/domains/domains";
import {
  registerExternalGroupRoleMappingRouter,
  registerOrgSsoSettingsRouter
} from "@app/domains/platform/user-federation/ce/module";

// Mounts User Federation's routers under /api/v1, recording audit logs through the Audit Log domain.
export const registerUserFederationRouters = async (server: FastifyZodProvider, domains: TDomains) => {
  const { auditLogRecorderService } = domains.auditLog;

  await server.register(registerOrgSsoSettingsRouter, {
    prefix: "/organization",
    orgSsoSettingsService: domains.userFederation.orgSsoSettingsService,
    auditLogRecorderService
  });
  await server.register(registerExternalGroupRoleMappingRouter, {
    prefix: "/scim/group-org-role-mappings",
    externalGroupRoleMappingsService: domains.userFederation.externalGroupRoleMappingsService,
    auditLogRecorderService
  });
};
