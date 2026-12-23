export type TGatewayV2 = {
  id: string;
  identityId: string | null;
  relayId: string | null;
  name: string;
  createdAt: string;
  updatedAt: string;
  heartbeat: string | null;
  heartbeatTTL: number | null;
  directAddress: string | null;
  directHeartbeat: string | null;
  cliVersion: string | null;
  cliVersionReportedAt: string | null;
  // Only the list and the single-gateway read return it; null when no update is recommended.
  recommendedCliVersion?: string | null;
  canRevoke: boolean;
  connectedResourcesCount: number;
  identity: {
    name: string;
    id: string;
  } | null;
  capabilities?: Record<string, unknown>;
};

export type GatewayAwsAuthConfig = {
  id: string;
  allowedPrincipalArns: string;
  allowedAccountIds: string;
  createdAt: string;
  updatedAt: string;
};

export type GatewayGcpAuthConfig = {
  id: string;
  type: "gce" | "iam";
  allowedServiceAccounts: string;
  allowedProjects: string;
  allowedZones: string;
  createdAt: string;
  updatedAt: string;
};

export type GatewayKubernetesAuthConfig = {
  id: string;
  kubernetesHost: string;
  allowedNamespaces: string;
  allowedNames: string;
  allowedAudience: string;
  verifyTlsCertificate: boolean;
  caCertificate: string;
  hasTokenReviewerJwt: boolean;
  tokenReviewMode: string;
  gatewayId: string | null;
  gatewayPoolId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type GatewayTokenAuthConfig = Record<string, never>;

export type GatewayIdentityAuthConfig = {
  identityId: string;
  identityName: string | null;
};

export type GatewayAuthMethodView =
  | { method: "aws"; config: GatewayAwsAuthConfig }
  | { method: "gcp"; config: GatewayGcpAuthConfig }
  | { method: "kubernetes"; config: GatewayKubernetesAuthConfig }
  | { method: "token"; config: GatewayTokenAuthConfig }
  | { method: "identity"; config: GatewayIdentityAuthConfig };

export type TGatewayV2WithAuthMethod = TGatewayV2 & {
  authMethod: GatewayAuthMethodView;
};

export type SettableAuthMethodInput =
  | {
      method: "aws";
      allowedPrincipalArns: string;
      allowedAccountIds: string;
    }
  | {
      method: "gcp";
      type: "gce" | "iam";
      allowedServiceAccounts: string;
      allowedProjects: string;
      allowedZones: string;
    }
  | {
      method: "kubernetes";
      // Omitted only in gateway review mode, where the gateway calls its own API server.
      kubernetesHost?: string;
      caCertificate?: string;
      // Write-only. Omitted means "keep the stored value"; an empty string clears it.
      tokenReviewerJwt?: string;
      tokenReviewMode?: string;
      gatewayId?: string | null;
      gatewayPoolId?: string | null;
      allowedNamespaces: string;
      allowedNames: string;
      allowedAudience?: string;
      verifyTlsCertificate?: boolean;
    }
  | { method: "token" };

export type TGatewayEnrollmentToken = {
  token: string;
  expiresAt: string;
};

export type TGatewayConnectedAppConnection = {
  id: string;
  name: string;
  app: string;
  projectId?: string | null;
  projectName?: string | null;
};

export type TGatewayConnectedDynamicSecret = {
  id: string;
  name: string;
  folderId: string;
  projectId: string;
  projectName: string;
  environmentSlug: string;
};

export type TGatewayConnectedKubernetesAuth = {
  id: string;
  identityId: string;
  identityName: string;
};

export type TGatewayConnectedPkiDiscoveryConfig = {
  id: string;
  name: string;
  projectId: string;
  projectName: string;
};

export type TGatewayConnectedPamAccount = {
  id: string;
  name: string;
  accountType: string;
  folderName: string | null;
};

export type TGatewayConnectedPamAccountTemplate = {
  id: string;
  name: string;
  type: string;
};

export type TGatewayConnectedIacProject = {
  id: string;
  name: string;
};

export type TGatewayConnectedResources = {
  appConnections: TGatewayConnectedAppConnection[];
  dynamicSecrets: TGatewayConnectedDynamicSecret[];
  kubernetesAuths: TGatewayConnectedKubernetesAuth[];
  pkiDiscoveryConfigs: TGatewayConnectedPkiDiscoveryConfig[];
  pamAccounts?: TGatewayConnectedPamAccount[];
  pamAccountTemplates?: TGatewayConnectedPamAccountTemplate[];
  iacProjects: TGatewayConnectedIacProject[];
};

export enum GatewayCapability {
  CertificateScan = "certificateScan",
  WindowsCertificateScan = "windowsCertificateScan",
  AdcsKerberos = "adcsKerberos",
  KubernetesCertificateScan = "kubernetesCertificateScan",
  IacRuns = "iacRuns"
}
