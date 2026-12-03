import { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";

import { TGithubOrgSyncService } from "../services/github-org-sync/service";
import { TLdapService } from "../services/ldap/service";
import { TOidcService } from "../services/oidc/service";
import { TSamlService } from "../services/saml/service";
import { TScimService } from "../services/scim/service";

// What the EE routes need, handed in where the routers are mounted. Routes never read from server.services.
export type TUserFederationEeRouterDeps = {
  auditLogRecorderService: TAuditLogRecorderService;
  telemetry: TTelemetryRecorder;
};

export type TSamlConfigRouterDeps = TUserFederationEeRouterDeps & {
  samlService: TSamlService;
  isLegacyPath?: boolean;
};

export type TOidcConfigRouterDeps = TUserFederationEeRouterDeps & { oidcService: TOidcService };

export type TLdapConfigRouterDeps = TUserFederationEeRouterDeps & {
  ldapService: TLdapService;
  isLegacyPath?: boolean;
};

export type TScimTokenRouterDeps = { scimService: TScimService };

export type TGithubOrgSyncConfigRouterDeps = Pick<TUserFederationEeRouterDeps, "telemetry"> & {
  githubOrgSyncService: TGithubOrgSyncService;
};
