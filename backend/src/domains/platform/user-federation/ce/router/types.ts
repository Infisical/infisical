import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";
import type { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import type { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import type { TSignInAuditDeps } from "@app/domains/platform/user-accounts/ce/module";
import type { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";

import { TSsoMethodDirectory } from "../services/dependencies";
import { TExternalGroupRoleMappingsService } from "../services/external-group-role-mappings/service";
import { TOrgSsoSettingsService } from "../services/org-sso-settings/service";
import { TSocialSignInService } from "../services/social-sign-in/service";

// What the routes need, handed in where the routers are mounted. Routes never read from server.services.
export type TOrgSsoSettingsRouterDeps = {
  orgSsoSettingsService: TOrgSsoSettingsService;
  auditLogRecorderService: TAuditLogRecorderService;
};

export type TExternalGroupRoleMappingRouterDeps = {
  externalGroupRoleMappingsService: TExternalGroupRoleMappingsService;
  auditLogRecorderService: TAuditLogRecorderService;
};

// Product analytics for a social sign-in, over the legacy telemetry service. Fire and forget.
export type TSocialSignInTelemetry = Pick<
  TTelemetryServiceFactory,
  | "identifyUser"
  | "sendLoopsEvent"
  | "sendHubSpotSignupEvent"
  | "sendPostHogEvents"
  | "isHubSpotSignupAttributionEnabled"
>;

export type TSocialSignInRouterDeps = TSignInAuditDeps & {
  socialSignInService: TSocialSignInService;
  instanceConfigService: Pick<TInstanceConfigService, "getOverridableEnv" | "getSettings">;
  organizationsService: TOrganizationsService;
  ssoMethodDirectory: Pick<TSsoMethodDirectory, "findOrgAuthMethods">;
  telemetry: TSocialSignInTelemetry;
};
