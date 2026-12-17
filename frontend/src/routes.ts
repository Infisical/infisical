import { index, layout, rootRoute, route, VirtualRouteNode } from "@tanstack/virtual-file-routes";

import { v4Routes } from "./pages/v4/routes";

const middleware = (fileName: string, virtualRoutes: VirtualRouteNode[]) =>
  layout(`middlewares/${fileName}`, virtualRoutes);

const adminRoute = route("/admin", [
  route("/welcome", "admin/WelcomePage/route.tsx"),
  route("/setup", "admin/SetupPage/route.tsx"),
  layout("admin-layout", "admin/layout.tsx", [
    index("admin/GeneralPage/route.tsx"),
    route("/encryption", "admin/EncryptionPage/route.tsx"),
    route("/authentication", "admin/AuthenticationPage/route.tsx"),
    route("/environment", "admin/EnvironmentPage/route.tsx"),
    route("/integrations", "admin/IntegrationsPage/route.tsx"),
    route("/caching", "admin/CachingPage/route.tsx"),
    route("/resources/overview", "admin/ResourceOverviewPage/route.tsx"),
    route("/access-management", "admin/AccessManagementPage/route.tsx")
  ])
]);

const secretManagerRoutes = route("/organizations/$orgId/projects/secret-management/$projectId", [
  layout("secret-manager-layout", "secret-manager/layout.tsx", [
    route("/overview", "secret-manager/OverviewPage/route.tsx"),
    route("/secrets/$envSlug", "secret-manager/SecretDashboardPage/route.tsx"),
    route("/approval", "secret-manager/SecretApprovalsPage/route.tsx"),
    route("/insights", "secret-manager/InsightsPage/route.tsx"),
    route("/settings", "secret-manager/SettingsPage/route.tsx"),
    route("/audit-logs", "project/AuditLogsPage/route-secret-manager.tsx"),
    route("/access-management", "project/AccessControlPage/route-secret-manager.tsx"),
    route("/app-connections", "project/AppConnectionsPage/route-secret-manager.tsx"),
    route("/roles/$roleSlug", "project/RoleDetailsBySlugPage/route-secret-manager.tsx"),
    route("/identities/$identityId", "project/IdentityDetailsByIDPage/route-secret-manager.tsx"),
    route("/members/$membershipId", "project/MemberDetailsByIDPage/route-secret-manager.tsx"),
    route("/groups/$groupId", "project/GroupDetailsByIDPage/route-secret-manager.tsx"),
    route("/integrations", [
      index("secret-manager/IntegrationsListPage/route.tsx"),
      route("/$integrationId", "secret-manager/IntegrationsDetailsByIDPage/route.tsx"),
      route(
        "/secret-syncs/$destination/$syncId",
        "secret-manager/SecretSyncDetailsByIDPage/route.tsx"
      ),
      route(
        "/aws-parameter-store/authorize",
        "secret-manager/integrations/AwsParameterStoreAuthorizePage/route.tsx"
      ),
      route(
        "/aws-parameter-store/create",
        "secret-manager/integrations/AwsParameterStoreConfigurePage/route.tsx"
      ),
      route(
        "/aws-secret-manager/authorize",
        "secret-manager/integrations/AwsSecretManagerAuthorizePage/route.tsx"
      ),
      route(
        "/aws-secret-manager/create",
        "secret-manager/integrations/AwsSecretManagerConfigurePage/route.tsx"
      ),
      route(
        "/azure-app-configuration/oauth2/callback",
        "secret-manager/integrations/AzureAppConfigurationOauthCallbackPage/route.tsx"
      ),
      route(
        "/azure-app-configuration/create",
        "secret-manager/integrations/AzureAppConfigurationConfigurePage/route.tsx"
      ),
      route(
        "/azure-devops/authorize",
        "secret-manager/integrations/AzureDevopsAuthorizePage/route.tsx"
      ),
      route(
        "/azure-devops/create",
        "secret-manager/integrations/AzureDevopsConfigurePage/route.tsx"
      ),
      route(
        "/azure-key-vault/authorize",
        "secret-manager/integrations/AzureKeyVaultAuthorizePage/route.tsx"
      ),
      route(
        "/azure-key-vault/oauth2/callback",
        "secret-manager/integrations/AzureKeyVaultOauthCallbackPage/route.tsx"
      ),
      route(
        "/azure-key-vault/create",
        "secret-manager/integrations/AzureKeyVaultConfigurePage/route.tsx"
      ),
      route(
        "/bitbucket/oauth2/callback",
        "secret-manager/integrations/BitbucketOauthCallbackPage/route.tsx"
      ),
      route("/bitbucket/create", "secret-manager/integrations/BitbucketConfigurePage/route.tsx"),
      route("/checkly/authorize", "secret-manager/integrations/ChecklyAuthorizePage/route.tsx"),
      route("/checkly/create", "secret-manager/integrations/ChecklyConfigurePage/route.tsx"),
      route("/circleci/authorize", "secret-manager/integrations/CircleCIAuthorizePage/route.tsx"),
      route("/circleci/create", "secret-manager/integrations/CircleCIConfigurePage/route.tsx"),
      route("/cloud-66/authorize", "secret-manager/integrations/Cloud66AuthorizePage/route.tsx"),
      route("/cloud-66/create", "secret-manager/integrations/Cloud66ConfigurePage/route.tsx"),
      route(
        "/cloudflare-pages/authorize",
        "secret-manager/integrations/CloudflarePagesAuthorizePage/route.tsx"
      ),
      route(
        "/cloudflare-pages/create",
        "secret-manager/integrations/CloudflarePagesConfigurePage/route.tsx"
      ),
      route(
        "/cloudflare-workers/authorize",
        "secret-manager/integrations/CloudflareWorkersAuthorizePage/route.tsx"
      ),
      route(
        "/cloudflare-workers/create",
        "secret-manager/integrations/CloudflareWorkersConfigurePage/route.tsx"
      ),
      route("/codefresh/authorize", "secret-manager/integrations/CodefreshAuthorizePage/route.tsx"),
      route("/codefresh/create", "secret-manager/integrations/CodefreshConfigurePage/route.tsx"),
      route(
        "/databricks/authorize",
        "secret-manager/integrations/DatabricksAuthorizePage/route.tsx"
      ),
      route("/databricks/create", "secret-manager/integrations/DatabricksConfigurePage/route.tsx"),
      route(
        "/digital-ocean-app-platform/authorize",
        "secret-manager/integrations/DigitalOceanAppPlatformAuthorizePage/route.tsx"
      ),
      route(
        "/digital-ocean-app-platform/create",
        "secret-manager/integrations/DigitalOceanAppPlatformConfigurePage/route.tsx"
      ),
      route("/flyio/authorize", "secret-manager/integrations/FlyioAuthorizePage/route.tsx"),
      route("/flyio/create", "secret-manager/integrations/FlyioConfigurePage/route.tsx"),
      route(
        "/gcp-secret-manager/authorize",
        "secret-manager/integrations/GcpSecretManagerAuthorizePage/route.tsx"
      ),
      route(
        "/gcp-secret-manager/create",
        "secret-manager/integrations/GcpSecretManagerConfigurePage/route.tsx"
      ),
      route(
        "/gcp-secret-manager/oauth2/callback",
        "secret-manager/integrations/GcpSecretManagerOauthCallbackPage/route.tsx"
      ),
      route(
        "/github/auth-mode-selection",
        "secret-manager/integrations/GithubAuthorizePage/route.tsx"
      ),
      route("/github/create", "secret-manager/integrations/GithubConfigurePage/route.tsx"),
      route(
        "/select-integration-auth",
        "secret-manager/integrations/SelectIntegrationAuthPage/route.tsx"
      ),
      route(
        "/github/oauth2/callback",
        "secret-manager/integrations/GithubOauthCallbackPage/route.tsx"
      ),
      route("/gitlab/authorize", "secret-manager/integrations/GitlabAuthorizePage/route.tsx"),
      route("/gitlab/create", "secret-manager/integrations/GitlabConfigurePage/route.tsx"),
      route(
        "/gitlab/oauth2/callback",
        "secret-manager/integrations/GitlabOauthCallbackPage/route.tsx"
      ),
      route(
        "/hashicorp-vault/authorize",
        "secret-manager/integrations/HashicorpVaultAuthorizePage/route.tsx"
      ),
      route(
        "/hashicorp-vault/create",
        "secret-manager/integrations/HashicorpVaultConfigurePage/route.tsx"
      ),

      route(
        "/hasura-cloud/authorize",
        "secret-manager/integrations/HasuraCloudAuthorizePage/route.tsx"
      ),
      route(
        "/hasura-cloud/create",
        "secret-manager/integrations/HasuraCloudConfigurePage/route.tsx"
      ),
      route(
        "/laravel-forge/authorize",
        "secret-manager/integrations/LaravelForgeAuthorizePage/route.tsx"
      ),
      route(
        "/laravel-forge/create",
        "secret-manager/integrations/LaravelForgeConfigurePage/route.tsx"
      ),
      route(
        "/netlify/oauth2/callback",
        "secret-manager/integrations/NetlifyOauthCallbackPage/route.tsx"
      ),
      route("/netlify/create", "secret-manager/integrations/NetlifyConfigurePage/route.tsx"),
      route(
        "/northflank/authorize",
        "secret-manager/integrations/NorthflankAuthorizePage/route.tsx"
      ),
      route("/northflank/create", "secret-manager/integrations/NorthflankConfigurePage/route.tsx"),
      route(
        "/octopus-deploy/authorize",
        "secret-manager/integrations/OctopusDeployAuthorizePage/route.tsx"
      ),
      route(
        "/octopus-deploy/create",
        "secret-manager/integrations/OctopusDeployConfigurePage/route.tsx"
      ),
      route("/qovery/authorize", "secret-manager/integrations/QoveryAuthorizePage/route.tsx"),
      route("/qovery/create", "secret-manager/integrations/QoveryConfigurePage/route.tsx"),
      route("/railway/authorize", "secret-manager/integrations/RailwayAuthorizePage/route.tsx"),
      route("/railway/create", "secret-manager/integrations/RailwayConfigurePage/route.tsx"),
      route("/render/authorize", "secret-manager/integrations/RenderAuthorizePage/route.tsx"),
      route("/render/create", "secret-manager/integrations/RenderConfigurePage/route.tsx"),
      route("/rundeck/authorize", "secret-manager/integrations/RundeckAuthorizePage/route.tsx"),
      route("/rundeck/create", "secret-manager/integrations/RundeckConfigurePage/route.tsx"),
      route("/supabase/authorize", "secret-manager/integrations/SupabaseAuthorizePage/route.tsx"),
      route("/supabase/create", "secret-manager/integrations/SupabaseConfigurePage/route.tsx"),
      route("/teamcity/authorize", "secret-manager/integrations/TeamcityAuthorizePage/route.tsx"),
      route("/teamcity/create", "secret-manager/integrations/TeamcityConfigurePage/route.tsx"),
      route(
        "/terraform-cloud/authorize",
        "secret-manager/integrations/TerraformCloudAuthorizePage/route.tsx"
      ),
      route(
        "/terraform-cloud/create",
        "secret-manager/integrations/TerraformCloudConfigurePage/route.tsx"
      ),
      route("/travisci/authorize", "secret-manager/integrations/TravisCIAuthorizePage/route.tsx"),
      route("/travisci/create", "secret-manager/integrations/TravisCIConfigurePage/route.tsx"),
      route("/windmill/authorize", "secret-manager/integrations/WindmillAuthorizePage/route.tsx"),
      route("/windmill/create", "secret-manager/integrations/WindmillConfigurePage/route.tsx"),
      route(
        "/vercel/oauth2/callback",
        "secret-manager/integrations/VercelOauthCallbackPage/route.tsx"
      ),
      route("/vercel/create", "secret-manager/integrations/VercelConfigurePage/route.tsx"),
      route(
        "/heroku/oauth2/callback",
        "secret-manager/integrations/HerokuOauthCallbackPage/route.tsx"
      ),
      route("/heroku/create", "secret-manager/integrations/HerokuConfigurePage/route.tsx")
    ])
  ])
]);

const secretManagerIntegrationsRedirect = route("/integrations", [
  route("/heroku/oauth2/callback", "secret-manager/integrations/route-heroku-oauth-redirect.tsx"),
  route(
    "/gcp-secret-manager/oauth2/callback",
    "secret-manager/integrations/route-gcp-oauth-redirect.tsx"
  ),
  route(
    "/bitbucket/oauth2/callback",
    "secret-manager/integrations/route-bitbucket-oauth-redirect.tsx"
  ),
  route("/vercel/oauth2/callback", "secret-manager/integrations/route-vercel-oauth-redirect.tsx"),
  route("/netlify/oauth2/callback", "secret-manager/integrations/route-netlify-oauth-redirect.tsx"),
  route("/gitlab/oauth2/callback", "secret-manager/integrations/route-gitlab-oauth-redirect.tsx"),
  route("/github/oauth2/callback", "secret-manager/integrations/route-github-oauth-redirect.tsx"),
  route(
    "/azure-key-vault/oauth2/callback",
    "secret-manager/integrations/route-azure-key-vault-oauth-redirect.tsx"
  ),
  route(
    "/azure-app-configuration/oauth2/callback",
    "secret-manager/integrations/route-azure-app-configurations-oauth-redirect.tsx"
  )
]);

const certManagerRoutes = route("/organizations/$orgId/cert-manager", [
  layout("cert-manager-layout", "cert-manager/layout.tsx", [
    index("cert-manager/DashboardPage/route-index.tsx"),
    route("/overview", "cert-manager/DashboardPage/route.tsx"),
    route("/policies", "cert-manager/PoliciesPage/route.tsx"),
    route("/inventory", "cert-manager/InventoryPage/route.tsx"),
    route("/certificate-authorities", "cert-manager/CertificateAuthoritiesPage/route.tsx"),
    route("/discovery", [
      index("cert-manager/DiscoveryPage/route.tsx"),
      route("/$discoveryId", "cert-manager/DiscoveryDetailsByIDPage/route.tsx"),
      route("/installations/$installationId", "cert-manager/InstallationDetailsByIDPage/route.tsx")
    ]),
    route("/alerting", "cert-manager/AlertingPage/route.tsx"),
    route("/applications", [
      index("cert-manager/ApplicationsPage/route.tsx"),
      route("/$applicationName", "cert-manager/ApplicationDetailsByIDPage/route.tsx")
    ]),
    route("/requests", "cert-manager/RequestsPage/route.tsx"),
    route("/code-signing", [
      index("cert-manager/CodeSigningPage/route.tsx"),
      route("/$signerId", [
        index("cert-manager/SignerDetailPage/route.tsx"),
        route("/operations/$operationId", "cert-manager/SigningOperationDetailPage/route.tsx")
      ])
    ]),
    route("/approvals", [
      index("cert-manager/ApprovalsPage/route.tsx"),
      route("/$approvalRequestId", "cert-manager/ApprovalRequestDetailPage/route.tsx")
    ]),
    route("/ca/$caId", "cert-manager/CertAuthDetailsByIDPage/route.tsx"),
    route("/certificate-profiles", [
      index("cert-manager/CertificateProfilesPage/route.tsx"),
      route("/$profileId", "cert-manager/CertificateProfileDetailsByIDPage/route.tsx")
    ]),
    route("/certificate-policies", [
      index("cert-manager/CertificatePoliciesPage/route.tsx"),
      route("/$policyId", "cert-manager/CertificatePolicyDetailsByIDPage/route.tsx")
    ]),
    route("/certificates/$certificateId", "cert-manager/CertificateDetailsByIDPage/route.tsx"),
    route("/hsm-connectors/$connectorId", "cert-manager/HsmConnectorDetailsByIDPage/route.tsx"),
    route("/pki-collections/$collectionId", "cert-manager/PkiCollectionDetailsByIDPage/routes.tsx"),
    route("/integrations", [
      index("cert-manager/IntegrationsListPage/route.tsx"),
      route("/$syncId", "cert-manager/PkiSyncDetailsByIDPage/route.tsx")
    ]),
    route("/settings", "cert-manager/SettingsPage/route.tsx"),
    route("/audit-logs", "project/AuditLogsPage/route-cert-manager.tsx"),
    route("/access-management", "project/AccessControlPage/route-cert-manager.tsx"),
    route("/app-connections", "project/AppConnectionsPage/route-cert-manager.tsx"),
    route("/roles/$roleSlug", "project/RoleDetailsBySlugPage/route-cert-manager.tsx"),
    route("/identities/$identityId", "project/IdentityDetailsByIDPage/route-cert-manager.tsx"),
    route("/members/$membershipId", "project/MemberDetailsByIDPage/route-cert-manager.tsx"),
    route("/groups/$groupId", "project/GroupDetailsByIDPage/route-cert-manager.tsx")
  ]),
  route("/subscribers", [
    index("redirects/cert-manager-subscribers-redirect.tsx"),
    route("/$subscriberName", "redirects/cert-manager-subscriber-redirect.tsx")
  ]),
  route("/certificate-templates", [
    index("redirects/cert-manager-certificate-templates-redirect.tsx")
  ])
]);

const kmsRoutes = route("/organizations/$orgId/projects/kms/$projectId", [
  layout("kms-layout", "kms/layout.tsx", [
    route("/overview", "kms/OverviewPage/route.tsx"),
    route("/kmip", "kms/KmipPage/route.tsx"),
    route("/settings", "kms/SettingsPage/route.tsx"),
    route("/audit-logs", "project/AuditLogsPage/route-kms.tsx"),
    route("/access-management", "project/AccessControlPage/route-kms.tsx"),
    route("/roles/$roleSlug", "project/RoleDetailsBySlugPage/route-kms.tsx"),
    route("/identities/$identityId", "project/IdentityDetailsByIDPage/route-kms.tsx"),
    route("/members/$membershipId", "project/MemberDetailsByIDPage/route-kms.tsx"),
    route("/groups/$groupId", "project/GroupDetailsByIDPage/route-kms.tsx")
  ])
]);

const infraManagerRoutes = route("/organizations/$orgId/projects/infra-management/$projectId", [
  layout("infra-manager-layout", "infra-manager/layout.tsx", [
    route("/overview", "infra-manager/InfraStacksPage/route-overview.tsx"),
    route("/stacks", [
      index("infra-manager/InfraStacksPage/route.tsx"),
      route("/$stackId", [
        route("/overview", "infra-manager/InfraOverviewPage/route.tsx"),
        route("/runs", [
          index("infra-manager/InfraRunsPage/route.tsx"),
          route("/$runId", "infra-manager/InfraRunDetailPage/route.tsx")
        ]),
        route("/state", "infra-manager/InfraStatePage/route.tsx"),
        route("/variables", "infra-manager/InfraVariablesPage/route-stack.tsx"),
        route("/settings", "infra-manager/InfraStackSettingsPage/route.tsx")
      ])
    ]),
    route("/variables", "infra-manager/InfraVariablesPage/route.tsx"),
    route("/settings", "infra-manager/InfraSettingsPage/route.tsx"),
    route("/audit-logs", "project/AuditLogsPage/route-infra-manager.tsx"),
    route("/access-management", "project/AccessControlPage/route-infra-manager.tsx"),
    route("/roles/$roleSlug", "project/RoleDetailsBySlugPage/route-infra-manager.tsx"),
    route("/identities/$identityId", "project/IdentityDetailsByIDPage/route-infra-manager.tsx"),
    route("/members/$membershipId", "project/MemberDetailsByIDPage/route-infra-manager.tsx"),
    route("/groups/$groupId", "project/GroupDetailsByIDPage/route-infra-manager.tsx")
  ])
]);

const secretScanningRoutes = route("/organizations/$orgId/secret-scanning", [
  layout("secret-scanning-layout", "secret-scanning/layout.tsx", [
    index("redirects/secret-scanning-index-redirect.tsx"),
    route("/data-sources", [
      index("secret-scanning/SecretScanningDataSourcesPage/route.tsx"),
      route("/$type/$dataSourceId", "secret-scanning/SecretScanningDataSourceByIdPage/route.tsx")
    ]),
    route("/findings", "secret-scanning/SecretScanningFindingsPage/route.tsx"),
    route("/settings", "secret-scanning/SettingsPage/route.tsx"),
    route("/audit-logs", "project/AuditLogsPage/route-secret-scanning.tsx"),
    route("/access-management", "project/AccessControlPage/route-secret-scanning.tsx"),
    route("/app-connections", "project/AppConnectionsPage/route-secret-scanning.tsx"),
    route("/roles/$roleSlug", "project/RoleDetailsBySlugPage/route-secret-scanning.tsx"),
    route("/identities/$identityId", "project/IdentityDetailsByIDPage/route-secret-scanning.tsx"),
    route("/members/$membershipId", "project/MemberDetailsByIDPage/route-secret-scanning.tsx"),
    route("/groups/$groupId", "project/GroupDetailsByIDPage/route-secret-scanning.tsx")
  ])
]);

const pamRoutes = route("/organizations/$orgId/pam", [
  layout("pam-layout", "pam/layout.tsx", [
    route("/access", [index("redirects/pam-org-access-redirect.tsx")]),
    route("/accounts", [
      index("pam/PamAccountsPage/route.tsx"),
      route("/my-accounts", "pam/PamAccountsPage/PamMyAccountsPage/route.tsx"),
      route("/$folderId", "pam/PamAccountsPage/PamFolderPage/route.tsx")
    ]),
    route("/templates", "pam/PamTemplatesPage/route.tsx"),
    route("/discovery", "pam/PamDiscoveryPage/route.tsx"),
    route("/sessions", "pam/PamSessionsPage/route.tsx"),
    route("/approval-requests", "pam/PamApprovalRequestsPage/route.tsx"),
    route("/audit-logs", "project/AuditLogsPage/route-pam.tsx"),

    route("/access-management", "project/AccessControlPage/route-pam.tsx"),
    route("/roles/$roleSlug", "project/RoleDetailsBySlugPage/route-pam.tsx"),
    route("/identities/$identityId", "project/IdentityDetailsByIDPage/route-pam.tsx"),
    route("/members/$membershipId", "project/MemberDetailsByIDPage/route-pam.tsx"),
    route("/groups/$groupId", "project/GroupDetailsByIDPage/route-pam.tsx")
  ])
]);

const agentVaultRoutes = route("/organizations/$orgId/projects/agent-vault/$projectId", [
  layout("agent-vault-layout", "agent-vault/layout.tsx", [
    index("redirects/agent-vault-index-redirect.tsx"),
    route("/sessions", "agent-vault/AgentVaultSessionsPage/route.tsx"),
    route("/access-bundles", [
      index("agent-vault/AgentVaultAccessBundlesPage/route.tsx"),
      route("/$accessBundleId", "agent-vault/AgentVaultAccessBundleDetailPage/route.tsx")
    ]),
    route("/services", "agent-vault/AgentVaultServicesPage/route.tsx"),
    route("/variables", "agent-vault/AgentVaultVariablesPage/route.tsx"),
    route("/skills", "agent-vault/AgentVaultSkillsPage/route.tsx"),
    route("/hooks", "agent-vault/AgentVaultHooksPage/route.tsx"),
    route("/proxies", "agent-vault/AgentVaultProxiesPage/route.tsx"),
    route("/mcp-gateways", "agent-vault/AgentVaultMcpGatewaysPage/route.tsx"),
    route("/settings", "agent-vault/AgentVaultSettingsPage/route.tsx"),
    route("/audit-logs", "project/AuditLogsPage/route-agent-vault.tsx"),

    route("/access-management", "project/AccessControlPage/route-agent-vault.tsx"),
    route("/roles/$roleSlug", "project/RoleDetailsBySlugPage/route-agent-vault.tsx"),
    route("/identities/$identityId", "project/IdentityDetailsByIDPage/route-agent-vault.tsx"),
    route("/members/$membershipId", "project/MemberDetailsByIDPage/route-agent-vault.tsx"),
    route("/groups/$groupId", "project/GroupDetailsByIDPage/route-agent-vault.tsx")
  ])
]);

const pamAccessRoute = route(
  "/organizations/$orgId/pam/accounts/$accountType/$accountId/access",
  "pam/PamAccountAccessPage/route.tsx"
);

const organizationRoutes = route("/organizations/$orgId", [
  route("/projects", "organization/ProjectsPage/route.tsx"),
  route("/projects/$type", "organization/ProjectsPage/ProjectTypePage/route.tsx"),
  route("/projects/kms/kmip-servers", [
    index("organization/KmipServersPage/route.tsx"),
    route("/$kmipServerId", "organization/KmipServersPage/KmipServerDetailsByIDPage/route.tsx")
  ]),
  route("/projects/secret-management/insights", "organization/SecretInsightsPage/route.tsx"),
  route("/projects/secret-management/secret-sharing", [
    index("organization/SecretSharingPage/route.tsx")
  ]),
  route("/projects/secret-management/product-settings", [
    index("organization/ProductSettingsPage/SecretsManagement/route.tsx"),
    route(
      "/project-templates/$templateId",
      "organization/ProductSettingsPage/SecretsManagement/project-templates/route.tsx"
    ),
    route(
      "/project-templates-v2/$templateId",
      "organization/ProductSettingsPage/SecretsManagement/project-templates-v2/route.tsx"
    )
  ]),
  route(
    "/projects/cert-manager/product-settings",
    "organization/ProductSettingsPage/CertManager/route.tsx"
  ),
  route(
    "/projects/secret-scanning/product-settings",
    "organization/ProductSettingsPage/SecretScanning/route.tsx"
  ),
  route("/projects/product-settings/$type", [
    index("organization/ProductSettingsPage/ProjectTemplates/route.tsx"),
    route(
      "/project-templates/$templateId",
      "organization/ProductSettingsPage/ProjectTemplates/project-templates/route.tsx"
    ),
    route(
      "/project-templates-v2/$templateId",
      "organization/ProductSettingsPage/ProjectTemplates/project-templates-v2/route.tsx"
    )
  ]),
  route("/access-management", "organization/AccessManagementPage/route.tsx"),
  route("/audit-logs", "organization/AuditLogsPage/route.tsx"),
  route("/billing", "organization/BillingPage/route.tsx"),
  route("/secret-sharing", "organization/SecretSharingPage/SecretSharingRedirectRoute.tsx"),
  route("/settings", [
    index("organization/SettingsPage/route.tsx"),
    route("/oauth/callback", "organization/SettingsPage/OauthCallbackPage/route.tsx")
  ]),
  route("/groups/$groupId", "organization/GroupDetailsByIDPage/route.tsx"),
  route("/members/$membershipId", "organization/UserDetailsByIDPage/route.tsx"),
  route("/roles/$roleId", "organization/RoleByIDPage/route.tsx"),
  route("/identities/$identityId", "organization/IdentityDetailsByIDPage/route.tsx"),
  route("/integrations", "organization/IntegrationsPage/route.tsx"),
  route("/sso", "organization/SsoPage/route.tsx"),
  route("/oauth-applications", "organization/OauthApplicationsPage/route.tsx"),
  route("/app-connections", [
    index("organization/AppConnections/AppConnectionsPage/route.tsx"),
    route(
      "/$appConnection/oauth/callback",
      "organization/AppConnections/OauthCallbackPage/route.tsx"
    ),
    route(
      "/github/manifest/callback",
      "organization/AppConnections/GitHubManifestCallbackPage/route.tsx"
    )
  ]),
  route("/networking", [
    index("organization/NetworkingPage/route.tsx"),
    route("/gateways/$gatewayId", "organization/NetworkingPage/GatewayDetailsByIDPage/route.tsx"),
    route("/relays/$relayId", "organization/NetworkingPage/RelayDetailsByIDPage/route.tsx")
  ])
]);

export const routes = rootRoute("root.tsx", [
  index("index.tsx"),
  route("/shared/secret/$secretId", "public/ViewSharedSecretByIDPage/route.tsx"),
  route("/shared/new", "public/ShareSecretPage/route.tsx"),
  route("/secret-request/secret/$secretRequestId", "public/ViewSecretRequestByIDPage/route.tsx"),
  route("/share-secret", "public/ShareSecretPage/legacy-route.tsx"),
  v4Routes,
  route("/cli-redirect", "auth/CliRedirectPage/route.tsx"),
  route("/account-blocked", "auth/AccountBlockedPage/route.tsx"),
  middleware("restrict-login-signup.tsx", [
    route("/admin/signup", "admin/SignUpPage/route.tsx"),
    route("/login", [
      index("auth/LoginPage/route.tsx"),
      route("/admin", "auth/AdminLoginPage/route.tsx"),
      route("/select-organization", "auth/SelectOrgPage/route.tsx"),
      route("/ldap", "auth/LoginLdapPage/route.tsx"),
      route("/oidc", "auth/LoginOidcPage/route.tsx"),
      route("/saml", "auth/LoginSamlPage/route.tsx"),
      route("/provider/error", "auth/ProviderErrorPage/route.tsx")
    ]),
    route("/signup", [
      index("auth/SignUpPage/route.tsx"),
      route("/sso", "auth/SignUpSsoPage/route.tsx")
    ]),
    route("/email-not-verified", "auth/EmailNotVerifiedPage/route.tsx"),
    route("/account-recovery-reset", "auth/AccountRecoveryResetPage/route.tsx"),
    route("/requestnewinvite", "auth/RequestNewInvitePage/route.tsx"),
    route("/signupinvite", "auth/SignUpInvitePage/route.tsx"),
    route("/account-recovery", "auth/AccountRecoveryEmailPage/route.tsx")
  ]),
  middleware("authenticate.tsx", [
    route("/password-setup", "auth/PasswordSetupPage/route.tsx"),
    route("/mfa-session/$mfaSessionId", "MfaSessionPage/route.tsx"),
    route("/agent-vault/oauth/callback", "agent-vault/AgentVaultOAuthCallbackPage/route.tsx"),
    route("/personal-settings", [
      layout("user/layout.tsx", [index("user/PersonalSettingsPage/route.tsx")])
    ]),
    route("/organizations/none", "organization/NoOrgPage/route.tsx"),
    route("/organizations/onboarding", "organization/SignupOnboardingPage/route.tsx"),
    route("/organization/oauth-consent", "organization/OauthConsentPage/route.tsx"),
    middleware("inject-org-details.tsx", [
      adminRoute,
      pamAccessRoute,
      route(
        "/organization/app-connections/$appConnection/oauth/callback",
        "redirects/oauth-callback-redirect.tsx"
      ),
      route(
        "/organization/settings/oauth/callback",
        "redirects/settings-oauth-callback-redirect.tsx"
      ),
      route(
        "/organization/app-connections/github/manifest/callback",
        "redirects/github-manifest-callback-redirect.tsx"
      ),
      route("/pam/access", "redirects/pam-access-redirect.tsx"),
      route("/agent-vault/mcp/authorize", "agent-vault/AgentVaultMcpAuthorizePage/route.tsx"),
      layout("org-layout", "organization/layout.tsx", [
        organizationRoutes,
        route("/organizations/$orgId/secret-manager/$projectId", [
          route("/approval", "secret-manager/redirects/redirect-approval-page.tsx")
        ]),
        secretManagerRoutes,
        secretManagerIntegrationsRedirect,
        certManagerRoutes,
        route(
          "/organizations/$orgId/projects/cert-manager/$projectId/$",
          "redirects/cert-manager-project-url-redirect.tsx"
        ),
        kmsRoutes,
        secretScanningRoutes,
        route(
          "/organizations/$orgId/projects/secret-scanning/$projectId/$",
          "redirects/secret-scanning-project-url-redirect.tsx"
        ),
        pamRoutes,
        agentVaultRoutes,
        infraManagerRoutes
      ])
    ])
  ])
]);
