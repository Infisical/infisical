import { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";
import type { TSignInAuditDeps } from "@app/domains/platform/user-accounts/ce/module";

import { TGithubOrgSyncService } from "../services/github-org-sync/service";
import { TLdapSignInService } from "../services/ldap-sign-in/service";
import { TLdapService } from "../services/ldap/service";
import { TOidcSignInService } from "../services/oidc-sign-in/service";
import { TOidcService } from "../services/oidc/service";
import { TSamlSignInService } from "../services/saml-sign-in/service";
import { TSamlService } from "../services/saml/service";
import { TScimGroupService } from "../services/scim-groups/service";
import { TScimUserService } from "../services/scim-users/service";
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

export type TScimRouterDeps = {
  scimUserService: TScimUserService;
  scimGroupService: TScimGroupService;
  signUpTelemetry: TSsoSignUpTelemetry;
};

export type TGithubOrgSyncConfigRouterDeps = TUserFederationEeRouterDeps & {
  githubOrgSyncService: TGithubOrgSyncService;
};

// Sign-up analytics for an account an SSO sign-in or SCIM created, over the legacy telemetry service. Fire and forget.
export type TSsoSignUpTelemetry = {
  recordSignUp(input: {
    distinctId: string;
    orgId: string;
    username: string;
    email: string;
    signupMethod: "saml" | "oidc" | "ldap" | "scim";
  }): void;
};

export type TSamlSignInRouterDeps = TSignInAuditDeps & {
  samlSignInService: TSamlSignInService;
  signUpTelemetry: TSsoSignUpTelemetry;
};

export type TOidcSignInRouterDeps = TSignInAuditDeps & {
  oidcSignInService: TOidcSignInService;
  signUpTelemetry: TSsoSignUpTelemetry;
};

export type TLdapSignInRouterDeps = TSignInAuditDeps & {
  ldapSignInService: TLdapSignInService;
  signUpTelemetry: TSsoSignUpTelemetry;
  isLegacyPath?: boolean;
};
