import {
  AUDIT_LOG_STREAM_REGISTER_ROUTER_MAP,
  registerAuditLogStreamRouter,
  registerDeprecatedProjectAuditLogRouter,
  registerIdentityTemplateRouter,
  registerKmipRouter,
  registerKmipServerRegistrationRouter,
  registerKmipServerRouter,
  registerKmipSpecRouter,
  type TDomains
} from "@app/domains/domains";
import { withRoutePrefix } from "@app/server/lib/with-route-prefix";
import { injectCertManagerProjectId } from "@app/server/plugins/inject-cert-manager-project-id";
import { buildAuditLogRouterDeps } from "@app/server/routes/audit-log-router-deps";
import { buildKmipRouterDeps } from "@app/server/routes/kmip-router-deps";

import { registerAccessApprovalPolicyRouter } from "./access-approval-policy-router";
import { registerAccessApprovalRequestRouter } from "./access-approval-request-router";
import { registerAgentProxyCaRouter } from "./agent-proxy-ca-router";
import { registerAgentVaultRouters } from "./agent-vault-routers";
import { registerAssumePrivilegeRouter } from "./assume-privilege-router";
import { registerCaCrlRouter } from "./certificate-authority-crl-router";
import { registerCaOcspRouter } from "./certificate-authority-ocsp-router";
import { registerDeprecatedSecretApprovalPolicyRouter } from "./deprecated-secret-approval-policy-router";
import { registerDynamicSecretLeaseRouter } from "./dynamic-secret-lease-router";
import { registerKubernetesDynamicSecretLeaseRouter } from "./dynamic-secret-lease-routers/kubernetes-lease-router";
import { registerDynamicSecretRouter } from "./dynamic-secret-router";
import { registerExternalKmsRouter } from "./external-kms-router";
import { EXTERNAL_KMS_REGISTER_ROUTER_MAP } from "./external-kms-routers";
import { registerGroupRouter } from "./group-router";
import { registerHoneyTokenRouter } from "./honey-token-router";
import { registerInsightsRouter } from "./insights-router";
import { registerPamRouters } from "./pam-routers";
import { registerPITRouter } from "./pit-router";
import { registerPkiAcmeRouter } from "./pki-acme-router";
import { registerPkiDiscoveryRouter } from "./pki-discovery-router";
import { registerPkiInstallationRouter } from "./pki-installation-router";
import { registerProjectRouter } from "./project-router";
import { registerProxiedServiceRouter } from "./proxied-service-router";
import { registerRemovedProductTombstoneRouter } from "./removed-product-tombstone-router";
import { registerScimRouter } from "./scim-router";
import { registerSecretApprovalRequestRouter } from "./secret-approval-request-router";
import { registerSecretRouter } from "./secret-router";
import { registerSecretScanningRouter } from "./secret-scanning-router";
import { registerSecretVersionRouter } from "./secret-version-router";
import { registerSubOrgRouter } from "./sub-org-router";
import { registerTrustedIpRouter } from "./trusted-ip-router";

export const registerV1EERoutes = async (server: FastifyZodProvider, { domains }: { domains: TDomains }) => {
  const auditLogRouterDeps = buildAuditLogRouterDeps(server, domains);
  await server.register(registerSubOrgRouter, { prefix: "/sub-organizations" });

  // depreciated in favour of infisical workspace
  await server.register(registerDeprecatedProjectAuditLogRouter, { prefix: "/workspace", ...auditLogRouterDeps });

  await server.register(
    async (projectRouter) => {
      await projectRouter.register(registerTrustedIpRouter);
      await projectRouter.register(registerAssumePrivilegeRouter);
      await projectRouter.register(registerProjectRouter);
    },
    { prefix: "/projects" }
  );

  await server.register(registerPITRouter, { prefix: "/pit" });
  await server.register(registerDeprecatedSecretApprovalPolicyRouter, { prefix: "/secret-approvals" });
  await server.register(registerSecretApprovalRequestRouter, {
    prefix: "/secret-approval-requests"
  });

  await server.register(registerAccessApprovalPolicyRouter, { prefix: "/access-approvals/policies" });
  await server.register(registerAccessApprovalRequestRouter, { prefix: "/access-approvals/requests" });

  await server.register(
    async (dynamicSecretRouter) => {
      await dynamicSecretRouter.register(registerDynamicSecretRouter);
      await dynamicSecretRouter.register(registerDynamicSecretLeaseRouter, { prefix: "/leases" });
      await dynamicSecretRouter.register(registerKubernetesDynamicSecretLeaseRouter, { prefix: "/leases/kubernetes" });
    },
    { prefix: "/dynamic-secrets" }
  );

  await server.register(registerHoneyTokenRouter, { prefix: "/honey-tokens" });

  await server.register(registerProxiedServiceRouter, { prefix: "/proxied-services" });
  await server.register(registerAgentProxyCaRouter, { prefix: "/organization/agent-proxy-ca" });

  await server.register(registerInsightsRouter, { prefix: "/insights" });

  await server.register(
    async (pkiRouter) => {
      await pkiRouter.register(injectCertManagerProjectId);

      await pkiRouter.register(registerCaCrlRouter, { prefix: "/crl" });
      await pkiRouter.register(registerCaOcspRouter, { prefix: "/ocsp" });
      await pkiRouter.register(registerPkiAcmeRouter, { prefix: "/acme" });
      await pkiRouter.register(registerPkiDiscoveryRouter, { prefix: "/discovery-jobs" });
      await pkiRouter.register(registerPkiInstallationRouter, { prefix: "/installations" });
    },
    { prefix: "/cert-manager" }
  );

  // 410 tombstones for the removed SSH and Agent Sentinel (AI MCP) products; see
  // the router file for rationale and removal conditions.
  await server.register(
    registerRemovedProductTombstoneRouter(
      "The Infisical SSH product has been removed. SSH host access is now available through Infisical PAM (https://infisical.com/docs/documentation/platform/pam/overview). If you are using 'infisical ssh' CLI commands, upgrade to the latest CLI version."
    ),
    { prefix: "/ssh" }
  );
  await server.register(
    registerRemovedProductTombstoneRouter(
      "The Infisical Agent Sentinel (MCP) product has been removed. See Agent Proxy for agent traffic management (https://infisical.com/docs/documentation/platform/agent-proxy/overview)."
    ),
    { prefix: "/ai/mcp" }
  );

  await server.register(registerScimRouter, { prefix: "/scim" });
  await server.register(registerSecretScanningRouter, { prefix: "/secret-scanning" });
  await server.register(registerSecretRouter, { prefix: "/secrets" });
  await server.register(registerSecretVersionRouter, { prefix: "/secret" });
  await server.register(registerGroupRouter, { prefix: "/groups" });

  await server.register(
    async (auditLogStreamRouter) => {
      await auditLogStreamRouter.register(registerAuditLogStreamRouter, auditLogRouterDeps);

      // Provider-specific endpoints
      await Promise.all(
        Object.entries(AUDIT_LOG_STREAM_REGISTER_ROUTER_MAP).map(([provider, router]) =>
          router(withRoutePrefix(auditLogStreamRouter, `/${provider}`), auditLogRouterDeps)
        )
      );
    },
    { prefix: "/audit-log-streams" }
  );

  await server.register(
    async (externalKmsRouter) => {
      await externalKmsRouter.register(registerExternalKmsRouter);

      // Provider-specific endpoints
      await Promise.all(
        Object.entries(EXTERNAL_KMS_REGISTER_ROUTER_MAP).map(([provider, router]) =>
          router(withRoutePrefix(externalKmsRouter, `/${provider}`))
        )
      );
    },
    { prefix: "/external-kms" }
  );
  await server.register(registerIdentityTemplateRouter, {
    prefix: "/identity-templates",
    authTemplateService: domains.machineIdentitiesEe.authTemplateService,
    auditLogRecorderService: domains.auditLogCore.auditLogRecorderService
  });

  await server.register(
    async (kmipRouter) => {
      const kmipDeps = buildKmipRouterDeps(server, domains);
      await kmipRouter.register(registerKmipRouter, kmipDeps);
      await kmipRouter.register(registerKmipServerRegistrationRouter, kmipDeps);
      await kmipRouter.register(registerKmipSpecRouter, { ...kmipDeps, prefix: "/spec" });
      await kmipRouter.register(registerKmipServerRouter, { ...kmipDeps, prefix: "/servers" });
    },
    { prefix: "/kmip" }
  );

  await server.register(registerPamRouters, { prefix: "/pam", domains });

  await server.register(registerAgentVaultRouters, { prefix: "/agent-vault" });
};
