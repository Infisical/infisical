import type { IdentityAuthMethod } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import { TClientCertificateHeaderKeys } from "@app/lib/certificates/client-certificate-header";

import type {
  TAliCloudAuthService,
  TAwsAuthService,
  TAzureAuthService,
  TGcpAuthService,
  TIdentityService,
  TOciAuthService,
  TJwtAuthService,
  TKubernetesAuthService,
  TOidcAuthService,
  TSpiffeAuthService,
  TLdapAuthService,
  TProjectIdentityService,
  TTlsCertAuthService,
  TTokenAuthService,
  TUniversalAuthService
} from "../services/dependencies";

// Login telemetry is keyed by the identity (`identity-<id>`), not the request's actor. Fire and forget.
export type TIdentityLoginTelemetry = {
  recordLogin(input: { identityId: string; orgId: string; authMethod: IdentityAuthMethod }): void;
};

// Routes get these at mount, never from server.services.
export type TMachineIdentitiesRouterDeps = {
  identityService: TIdentityService;
  projectIdentityService: TProjectIdentityService;
  universalAuthService: TUniversalAuthService;
  tokenAuthService: TTokenAuthService;
  awsAuthService: TAwsAuthService;
  gcpAuthService: TGcpAuthService;
  azureAuthService: TAzureAuthService;
  aliCloudAuthService: TAliCloudAuthService;
  ociAuthService: TOciAuthService;
  jwtAuthService: TJwtAuthService;
  kubernetesAuthService: TKubernetesAuthService;
  oidcAuthService: TOidcAuthService;
  spiffeAuthService: TSpiffeAuthService;
  tlsCertAuthService: TTlsCertAuthService;
  clientCertificateHeaderKeys: TClientCertificateHeaderKeys;
  ldapAuthService: TLdapAuthService;
  auditLogRecorderService: TAuditLogRecorderService;
  // Login routes have no request actor: their audits are recorded on a system context for the identity's org.
  actorContextService: Pick<TActorContextService<TActorContext>, "system">;
  telemetry: TTelemetryRecorder;
  loginTelemetry: TIdentityLoginTelemetry;
};
