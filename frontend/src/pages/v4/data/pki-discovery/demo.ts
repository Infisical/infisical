import { useRouterState } from "@tanstack/react-router";
import { AxiosError, AxiosHeaders } from "axios";

import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { withManualScanTime } from "@app/hooks/api/pkiDiscovery/manual-scan";
import { isPkiDiscoveryScanInFlight } from "@app/hooks/api/pkiDiscovery/polling";
import {
  PkiCertificateFileFormat,
  PkiCloudLocationKind,
  PkiDiscoveryScannedTargetStatus,
  PkiDiscoveryScanStatus,
  PkiDiscoveryType,
  PkiInstallationLocationType,
  PkiInstallationType,
  PkiKeystoreStatus,
  type TPkiDiscovery,
  type TPkiDiscoveryScan,
  type TPkiDiscoveryScannedTarget,
  type TPkiInstallation,
  type TPkiInstallationCert,
  WindowsCertificateStore
} from "@app/hooks/api/pkiDiscovery/types";
import type { SubscriptionPlan } from "@app/hooks/api/subscriptions/types";

import { saved } from "../../access/toast";
import { createFixtureStore } from "../fixture-store";
import type { PkiDiscoveryAdapter, THostConnection } from "./contract";

const projectId = "internal-pki";
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 36e5).toISOString();
const daysFromNow = (days: number) => new Date(Date.now() + days * 864e5).toISOString();
const ok = <T>(data: T) => ({ data, isPending: false, error: null });
const missing = () => ({ data: undefined, isPending: false, error: null });

const US_POOL = "4a8e2c60-1b7d-4f39-a5e0-8c3b6d9f2e17";

const hostConnections: THostConnection[] = [
  {
    id: "5e1c9a72-3d4b-4f08-9a6e-2b7c0d8e1f43",
    name: "web-fleet-ssh",
    projectId,
    gatewayPoolId: US_POOL,
    app: AppConnection.SSH
  },
  {
    id: "8b2d4f61-7a3c-4e95-b0d1-6c9e2a5f7b38",
    name: "bastion-ssh",
    projectId,
    app: AppConnection.SSH
  },
  {
    id: "c4a7e1d9-2b6f-4083-9e5a-1d3c8b0f6a27",
    name: "iis-prod-winrm",
    projectId,
    gatewayPoolId: US_POOL,
    app: AppConnection.WinRM
  },
  {
    id: "7585069b-0e1d-4161-90bd-eab36339d051",
    name: "prod-cluster",
    projectId,
    gatewayPoolId: US_POOL,
    app: AppConnection.Kubernetes
  },
  {
    id: "a1f3c5e7-9b2d-4f60-8e4a-6c1d3b5f7e92",
    name: "aws-prod-readonly",
    projectId,
    app: AppConnection.AWS
  },
  {
    id: "d6b8e0a2-4c7f-4195-b3d6-8f2a0c4e6b17",
    name: "aws-staging-readonly",
    projectId,
    app: AppConnection.AWS
  },
  {
    id: "e3c9a1f5-7d2b-4e86-9a04-1b5d7f3c9e28",
    name: "aws-prod-audit",
    projectId,
    app: AppConnection.AWS
  }
];

const connectionsFor = (ids: string[] = []) => {
  const wanted = new Set(ids);
  return hostConnections
    .filter((connection) => wanted.has(connection.id))
    .map(({ id, name }) => ({ id, name }));
};

// What the server derives from a job's runs and the other jobs. Left out of the stored sample jobs, so none of it can be
// set by hand and disagree with the runs the job's page shows; withScanState adds it.
type SampleJob = Omit<
  TPkiDiscovery,
  | "lastScannedAt"
  | "scanInFlight"
  | "otherScanInFlight"
  | "manualScanAvailableInSeconds"
  | "manualScanAvailableAt"
>;

const discovery = (
  id: string,
  name: string,
  discoveryType: PkiDiscoveryType,
  targetConfig: TPkiDiscovery["targetConfig"],
  extra: Partial<SampleJob> = {}
): SampleJob => ({
  id,
  projectId,
  name,
  description: null,
  discoveryType,
  targetConfig,
  isAutoScanEnabled: true,
  scanIntervalDays: 7,
  gatewayId: null,
  gatewayPoolId: null,
  gatewayName: null,
  gatewayPoolName: null,
  isActive: true,
  lastScanStatus: PkiDiscoveryScanStatus.Completed,
  lastScanJobId: null,
  lastScanMessage: null,
  certificatesFound: 0,
  installationsFound: 0,
  createdAt: hoursAgo(24 * 40),
  updatedAt: hoursAgo(6),
  editVersion: "1",
  connections: connectionsFor(targetConfig.connectionIds),
  ...extra
});

const EDGE = "1f7c3a95-6e2d-4b81-a0c4-9d5e8f2b7a16";
const LINUX = "6a2e9d14-8c5b-4f37-b1e0-3d7a9c2f5e84";
const WINDOWS = "b9d4f2a6-1e7c-4053-8a9b-5c2e0d6f3a71";
const PARTNER = "e3c8a1f5-9b2d-4e64-a7f0-8d1b6c4e2a95";
const KUBERNETES = "30da47c9-7701-4919-91c8-5fed471c9729";
const AWS_ACM = "8e4b2f60-1c9d-4a73-b5e8-0d2f6a4c8b31";
const ACM_SCAN_NOTE =
  "AWS Certificate Manager in ap-southeast-2 (aws-staging-readonly): AWS rejected the connection's credentials in this region, so the region is likely not enabled for this account. Enable it in the account's AWS settings, or remove it from the job.";
const AWS_PROD_ACCOUNT = "123456789012";
const AWS_STAGING_ACCOUNT = "210987654321";
const ACM_REGIONS = ["us-east-1", "eu-west-1", "ap-southeast-2"];
const acmScannedTargets: TPkiDiscoveryScannedTarget[] = ACM_REGIONS.flatMap((region) => [
  {
    connectionName: "aws-prod-readonly",
    accountId: AWS_PROD_ACCOUNT,
    region,
    status: PkiDiscoveryScannedTargetStatus.Complete
  },
  {
    connectionName: "aws-staging-readonly",
    accountId: AWS_STAGING_ACCOUNT,
    region,
    status:
      region === "ap-southeast-2"
        ? PkiDiscoveryScannedTargetStatus.Failed
        : PkiDiscoveryScannedTargetStatus.Complete
  },
  {
    connectionName: "aws-prod-audit",
    accountId: AWS_PROD_ACCOUNT,
    region,
    status: PkiDiscoveryScannedTargetStatus.Complete,
    readBy: "aws-prod-readonly"
  }
]);

// From before aws-prod-audit was added to the job, when the staging account still had ap-southeast-2 enabled.
const olderAcmScannedTargets = acmScannedTargets
  .filter(({ connectionName }) => connectionName !== "aws-prod-audit")
  .map((target) => ({ ...target, status: PkiDiscoveryScannedTargetStatus.Complete }));

const discoveries = createFixtureStore<SampleJob[]>([
  discovery(
    EDGE,
    "edge-tls-sweep",
    PkiDiscoveryType.Network,
    {
      domains: ["api.acme.dev", "payments.acme.dev", "dashboard.acme.dev"],
      ipRanges: ["10.0.4.0/28"],
      ports: "443,8443"
    },
    {
      description: "Public endpoints and the production load balancers",
      gatewayPoolId: US_POOL,
      gatewayPoolName: "us-primary",
      certificatesFound: 6,
      installationsFound: 3
    }
  ),
  discovery(
    LINUX,
    "linux-web-fleet",
    PkiDiscoveryType.LinuxServer,
    {
      connectionIds: [hostConnections[0].id],
      searchFolderPaths: ["/etc/ssl", "/etc/nginx", "/opt"],
      skipFolderPaths: ["/opt/backups"],
      maxFolderDepth: 8,
      maxFileSizeKb: 512,
      importStandaloneCaCertificates: false
    },
    {
      lastScanMessage: "2 folders could not be read: /opt/vault, /etc/ssl/private",
      certificatesFound: 3,
      installationsFound: 2
    }
  ),
  discovery(
    WINDOWS,
    "windows-iis-hosts",
    PkiDiscoveryType.WindowsServer,
    {
      connectionIds: [hostConnections[2].id],
      certificateStores: [WindowsCertificateStore.Personal, WindowsCertificateStore.WebHosting],
      importStandaloneCaCertificates: false
    },
    {
      scanIntervalDays: 1,
      certificatesFound: 1,
      installationsFound: 1
    }
  ),
  discovery(
    KUBERNETES,
    "prod-cluster-tls",
    PkiDiscoveryType.Kubernetes,
    { connectionIds: [hostConnections[3].id], namespaces: ["ingress-nginx", "payments"] },
    {
      description: "TLS secrets in the production cluster",
      certificatesFound: 1,
      installationsFound: 1
    }
  ),
  discovery(
    AWS_ACM,
    "aws-acm-accounts",
    PkiDiscoveryType.AwsAcm,
    {
      connectionIds: [hostConnections[4].id, hostConnections[5].id, hostConnections[6].id],
      regions: ACM_REGIONS
    },
    {
      description: "ACM certificates in the production and staging accounts",
      lastScanMessage: ACM_SCAN_NOTE,
      certificatesFound: 3,
      installationsFound: 4
    }
  ),
  discovery(
    PARTNER,
    "partner-endpoints",
    PkiDiscoveryType.Network,
    { domains: ["sso.partner-portal.example", "files.partner-portal.example"], ports: "443" },
    {
      isActive: false,
      isAutoScanEnabled: false,
      scanIntervalDays: null,
      lastScanStatus: PkiDiscoveryScanStatus.Failed,
      lastScanMessage: "Connection timed out on files.partner-portal.example:443"
    }
  )
]);

const scan = (
  id: string,
  discoveryConfigId: string,
  startedHoursAgo: number,
  status: PkiDiscoveryScanStatus,
  counts: [number, number, number],
  errorMessage: string | null = null
): TPkiDiscoveryScan => ({
  id,
  discoveryConfigId,
  startedAt: hoursAgo(startedHoursAgo),
  completedAt:
    status === PkiDiscoveryScanStatus.Running
      ? null
      : new Date(Date.now() - startedHoursAgo * 36e5 + 41_300).toISOString(),
  status,
  targetsScannedCount: counts[0],
  targetsFailedCount: 0,
  certificatesFoundCount: counts[1],
  installationsFoundCount: counts[2],
  installationsRemovedCount: 0,
  errorMessage,
  createdAt: hoursAgo(startedHoursAgo),
  updatedAt: hoursAgo(startedHoursAgo)
});

const withTargets = (
  run: TPkiDiscoveryScan,
  scannedTargets: TPkiDiscoveryScannedTarget[]
): TPkiDiscoveryScan => ({
  ...run,
  scannedTargets,
  targetsScannedCount: scannedTargets.length,
  targetsFailedCount: scannedTargets.filter(({ status }) =>
    [
      PkiDiscoveryScannedTargetStatus.Failed,
      PkiDiscoveryScannedTargetStatus.Partial,
      PkiDiscoveryScannedTargetStatus.Ignored
    ].includes(status)
  ).length
});

const scans = createFixtureStore<TPkiDiscoveryScan[]>([
  scan("5b0e2c41-a1", EDGE, 6, PkiDiscoveryScanStatus.Completed, [19, 6, 3]),
  scan("5b0e2c41-a2", EDGE, 6 + 168, PkiDiscoveryScanStatus.Completed, [19, 5, 3]),
  scan(
    "5b0e2c41-a3",
    EDGE,
    6 + 336,
    PkiDiscoveryScanStatus.Failed,
    [0, 0, 0],
    "Gateway pool us-primary has no healthy members"
  ),
  {
    ...scan(
      "5b0e2c41-b1",
      LINUX,
      28,
      PkiDiscoveryScanStatus.Completed,
      [1, 3, 2],
      "2 folders could not be read: /opt/vault, /etc/ssl/private"
    ),
    targetsFailedCount: 1
  },
  scan("5b0e2c41-e1", KUBERNETES, 3, PkiDiscoveryScanStatus.Completed, [1, 1, 1]),
  {
    ...scan("5b0e2c41-e2", KUBERNETES, 3 + 168, PkiDiscoveryScanStatus.Completed, [1, 2, 2]),
    installationsRemovedCount: 1
  },
  withTargets(
    scan("5b0e2c41-f1", AWS_ACM, 2, PkiDiscoveryScanStatus.Completed, [9, 3, 4], ACM_SCAN_NOTE),
    acmScannedTargets
  ),
  {
    ...withTargets(
      scan("5b0e2c41-f2", AWS_ACM, 2 + 168, PkiDiscoveryScanStatus.Completed, [6, 4, 6]),
      olderAcmScannedTargets
    ),
    installationsRemovedCount: 2
  },
  scan("5b0e2c41-c2", WINDOWS, 25, PkiDiscoveryScanStatus.Completed, [1, 1, 1]),
  scan(
    "5b0e2c41-d1",
    PARTNER,
    24 * 12,
    PkiDiscoveryScanStatus.Failed,
    [2, 0, 0],
    "Connection timed out on files.partner-portal.example:443"
  )
]);

const cert = (
  installationId: string,
  certificateId: string,
  commonName: string,
  serialNumber: string,
  expiresInDays: number
): TPkiInstallationCert => ({
  id: `${installationId.slice(0, 8)}-${certificateId.slice(0, 8)}`,
  installationId,
  certificateId,
  firstSeenAt: hoursAgo(24 * 30),
  lastSeenAt: hoursAgo(6),
  createdAt: hoursAgo(24 * 30),
  updatedAt: hoursAgo(6),
  commonName,
  serialNumber,
  notBefore: hoursAgo(24 * 200),
  notAfter: daysFromNow(expiresInDays)
});

const installation = (
  id: string,
  locationType: PkiInstallationLocationType,
  locationDetails: TPkiInstallation["locationDetails"],
  extra: Partial<TPkiInstallation> = {}
): TPkiInstallation => {
  const certificates = extra.certificates ?? [];
  const certificateNames = certificates.map(({ commonName }) => commonName ?? "").slice(0, 10);
  return {
    id,
    projectId,
    locationType,
    locationDetails,
    locationFingerprint: id,
    name: null,
    type: PkiInstallationType.Server,
    metadata: null,
    lastSeenAt: hoursAgo(6),
    createdAt: hoursAgo(24 * 30),
    updatedAt: hoursAgo(6),
    certificatesCount: certificates.length,
    certificateNames,
    primaryCertName: certificateNames[0] ?? null,
    discoveryName: null,
    ...extra,
    certificates
  };
};

const LB = "f4b81c2e-7a3d-4e60-95b8-1d6c0e2a7f39";
const INGRESS = "3a9e5d71-0c8b-4f24-a6d3-7e2b1f9c5a08";
const DASHBOARD = "70c2e9a4-5b1d-4f86-9e3a-2d8c6b0f4a15";
const NGINX_FILE = "2d6f9b13-8e4a-4c70-a5b1-9f3e7c2d0a64";
const KEYSTORE = "9a5c1e70-3f2b-4d98-b6e4-0c7a2d5f8e31";
const IIS = "c7e2a4b9-6d1f-4053-8b9c-3e5a0f7d2c16";
const WILDCARD_SECRET = "bda8ea48-02ec-4881-b516-6d8ec2c532ff";
const ACM_ALB = "5d7f9b1e-3a6c-4e82-9f0b-2c4e6a8d0f53";
const ACM_API_CERT = "e2a4c6f8-0b3d-4597-a1c3-5e7f9b2d4a68";
const ACM_PAYMENTS_CERT = "4c6e8a0b-2d5f-4719-b3e5-7a9c1e3f5b80";
const ACM_STAGING_CERT = "8a0c2e4f-6b1d-4835-97e9-d1f3a5b7c204";
const ALB_ARN = `arn:aws:elasticloadbalancing:us-east-1:${AWS_PROD_ACCOUNT}:loadbalancer/app/prod-edge/50dc6c495c0c9188`;
const API_CERT_ARN = `arn:aws:acm:us-east-1:${AWS_PROD_ACCOUNT}:certificate/7c1e3a5f-9b2d-4e60-8a4c-6f1d3b5e7a92`;
const PAYMENTS_CERT_ARN = `arn:aws:acm:us-east-1:${AWS_PROD_ACCOUNT}:certificate/2f4a6c8e-0b1d-4395-a7c9-e1b3d5f7a906`;
const STAGING_CERT_ARN = `arn:aws:acm:us-east-1:${AWS_PROD_ACCOUNT}:certificate/b3d5f7a9-1c2e-4d60-8b4f-0a6c8e1d3f52`;

const installationDiscoveries: Record<string, string[]> = {
  [LB]: [EDGE],
  [INGRESS]: [EDGE],
  [DASHBOARD]: [EDGE],
  [NGINX_FILE]: [LINUX],
  [KEYSTORE]: [LINUX],
  [IIS]: [WINDOWS],
  [WILDCARD_SECRET]: [KUBERNETES],
  [ACM_ALB]: [AWS_ACM],
  [ACM_API_CERT]: [AWS_ACM],
  [ACM_PAYMENTS_CERT]: [AWS_ACM],
  [ACM_STAGING_CERT]: [AWS_ACM]
};

const acmInstallation = (
  id: string,
  name: string,
  arn: string,
  location: Pick<TPkiInstallation["locationDetails"], "kind" | "awsService" | "inUse">,
  certificates: TPkiInstallationCert[],
  type = PkiInstallationType.Unknown
) =>
  installation(
    id,
    PkiInstallationLocationType.Cloud,
    {
      ...location,
      accountId: AWS_PROD_ACCOUNT,
      region: "us-east-1",
      arn
    },
    {
      name,
      type,
      discoveryName: "aws-acm-accounts",
      lastSeenAt: hoursAgo(2),
      certificates
    }
  );

const installations = createFixtureStore<TPkiInstallation[]>([
  installation(
    LB,
    PkiInstallationLocationType.Network,
    { ipAddress: "10.0.4.12", port: 443, gatewayName: "prod-us-east" },
    {
      name: "lb-prod-1",
      type: PkiInstallationType.LoadBalancer,
      discoveryName: "edge-tls-sweep",
      certificates: [
        cert(LB, "0f6b2d84-1e9a-4c37-b5d2-8a3e7c1f9d06", "api.acme.dev", "4FA19C2B7E11D0E2", 84),
        cert(
          LB,
          "6c1e8a3f-4b2d-4f90-8e75-d03a9b6c2e41",
          "payments.acme.dev",
          "610BE4935AC7284D",
          13
        )
      ]
    }
  ),
  installation(
    INGRESS,
    PkiInstallationLocationType.Network,
    { fqdn: "ingress.prod-us-east.acme.internal", port: 443, gatewayName: "prod-us-east" },
    {
      name: "ingress-nginx",
      type: PkiInstallationType.Container,
      discoveryName: "edge-tls-sweep",
      certificates: [
        cert(
          INGRESS,
          "2e5f8c97-0a4b-4d61-8f3c-9b7d1e6a2c58",
          "*.edge.acme.dev",
          "0A5FC271E83499D3",
          27
        )
      ]
    }
  ),
  installation(
    DASHBOARD,
    PkiInstallationLocationType.Network,
    { fqdn: "dashboard.acme.dev", port: 8443 },
    {
      discoveryName: "edge-tls-sweep",
      lastSeenAt: hoursAgo(30),
      certificates: [
        cert(
          DASHBOARD,
          "d84c1b6e-2f73-4a95-b0e8-7c5a3d9f1e26",
          "dashboard.acme.dev",
          "7D3E20AFC4591B86",
          40
        )
      ]
    }
  ),
  installation(
    NGINX_FILE,
    PkiInstallationLocationType.Filesystem,
    {
      hostIdentifier: "10.0.8.21",
      hostname: "web-01",
      filePath: "/etc/nginx/certs/api.acme.dev.pem",
      format: PkiCertificateFileFormat.Pem
    },
    {
      discoveryName: "linux-web-fleet",
      connection: { id: hostConnections[0].id, name: hostConnections[0].name },
      lastSeenAt: hoursAgo(28),
      certificates: [
        cert(
          NGINX_FILE,
          "0f6b2d84-1e9a-4c37-b5d2-8a3e7c1f9d06",
          "api.acme.dev",
          "4FA19C2B7E11D0E2",
          84
        )
      ]
    }
  ),
  installation(
    KEYSTORE,
    PkiInstallationLocationType.Keystore,
    {
      hostIdentifier: "10.0.8.22",
      hostname: "web-02",
      filePath: "/opt/payments/keystore.p12",
      format: PkiCertificateFileFormat.Pkcs12
    },
    {
      name: "payments-keystore",
      discoveryName: "linux-web-fleet",
      connection: { id: hostConnections[0].id, name: hostConnections[0].name },
      metadata: { keystoreStatus: PkiKeystoreStatus.Locked },
      lastSeenAt: hoursAgo(28)
    }
  ),
  installation(
    IIS,
    PkiInstallationLocationType.OsStore,
    {
      hostIdentifier: "10.0.12.5",
      hostname: "IIS-PROD-01",
      storeLocation: "LocalMachine",
      storeName: WindowsCertificateStore.WebHosting,
      thumbprint: "9C41E07A2B5D83F6E1C0A4B7D2E95F3A08C6B1D4",
      hasPrivateKey: true
    },
    {
      discoveryName: "windows-iis-hosts",
      connection: { id: hostConnections[2].id, name: hostConnections[2].name },
      lastSeenAt: hoursAgo(25),
      certificates: [
        cert(
          IIS,
          "6c1e8a3f-4b2d-4f90-8e75-d03a9b6c2e41",
          "payments.acme.dev",
          "610BE4935AC7284D",
          13
        )
      ]
    }
  ),
  installation(
    WILDCARD_SECRET,
    PkiInstallationLocationType.KubernetesSecret,
    {
      clusterId: "5c3844e3-5e2a-435c-94ae-c5b9fa64fd48",
      clusterName: "prod-cluster",
      namespace: "ingress-nginx",
      secretName: "wildcard-tls"
    },
    {
      name: "prod-cluster:ingress-nginx/wildcard-tls",
      type: PkiInstallationType.Container,
      discoveryName: "prod-cluster-tls",
      connection: { id: hostConnections[3].id, name: hostConnections[3].name },
      lastSeenAt: hoursAgo(3),
      certificates: [
        cert(
          WILDCARD_SECRET,
          "2e5f8c97-0a4b-4d61-8f3c-9b7d1e6a2c58",
          "*.edge.acme.dev",
          "0A5FC271E83499D3",
          27
        )
      ]
    }
  ),
  acmInstallation(
    ACM_ALB,
    `us-east-1:app/prod-edge (${AWS_PROD_ACCOUNT})`,
    ALB_ARN,
    { kind: PkiCloudLocationKind.AwsResource, awsService: "elasticloadbalancing" },
    [
      cert(ACM_ALB, "0f6b2d84-1e9a-4c37-b5d2-8a3e7c1f9d06", "api.acme.dev", "4FA19C2B7E11D0E2", 84),
      cert(
        ACM_ALB,
        "6c1e8a3f-4b2d-4f90-8e75-d03a9b6c2e41",
        "payments.acme.dev",
        "610BE4935AC7284D",
        13
      )
    ],
    PkiInstallationType.LoadBalancer
  ),
  acmInstallation(
    ACM_API_CERT,
    "us-east-1:acm/api.acme.dev (7c1e3a5f)",
    API_CERT_ARN,
    { kind: PkiCloudLocationKind.AwsAcmCertificate, awsService: "acm", inUse: true },
    [
      cert(
        ACM_API_CERT,
        "0f6b2d84-1e9a-4c37-b5d2-8a3e7c1f9d06",
        "api.acme.dev",
        "4FA19C2B7E11D0E2",
        84
      )
    ]
  ),
  acmInstallation(
    ACM_PAYMENTS_CERT,
    "us-east-1:acm/payments.acme.dev (2f4a6c8e)",
    PAYMENTS_CERT_ARN,
    { kind: PkiCloudLocationKind.AwsAcmCertificate, awsService: "acm", inUse: true },
    [
      cert(
        ACM_PAYMENTS_CERT,
        "6c1e8a3f-4b2d-4f90-8e75-d03a9b6c2e41",
        "payments.acme.dev",
        "610BE4935AC7284D",
        13
      )
    ]
  ),
  acmInstallation(
    ACM_STAGING_CERT,
    "us-east-1:acm/staging.acme.dev (b3d5f7a9)",
    STAGING_CERT_ARN,
    { kind: PkiCloudLocationKind.AwsAcmCertificate, awsService: "acm", inUse: false },
    [
      cert(
        ACM_STAGING_CERT,
        "e0a6c3b9-8f14-4d72-b6e5-2c9a7d0f4b83",
        "staging.acme.dev",
        "C37B550EA219D8F4",
        -7
      )
    ]
  )
]);

const page = <T>(rows: T[], offset = 0, limit = 25) => rows.slice(offset, offset + limit);

const matches = (search: string | undefined, ...values: (string | null | undefined)[]) =>
  !search || values.some((value) => value?.toLowerCase().includes(search.trim().toLowerCase()));

const announce =
  <TVariables, TData>(
    message: string | ((variables: TVariables) => string),
    run: (variables: TVariables) => TData
  ) =>
  () => ({
    mutateAsync: async (variables: TVariables) => {
      const data = run(variables);
      saved(typeof message === "string" ? message : message(variables));
      return data;
    },
    isPending: false
  });

const SCENARIOS = ["default", "scan-running"] as const;
type Scenario = (typeof SCENARIOS)[number];

const useScenario = () =>
  useRouterState({
    select: (state) => {
      const value = (state.location.search as { scenario?: unknown }).scenario;
      return SCENARIOS.find((scenario) => scenario === value) ?? "default";
    }
  });

// While one job scans, no other can be run, so the running job is a scenario and the default always has one to run.
const jobsIn = (scenario: Scenario, rows: SampleJob[]) =>
  scenario === "scan-running"
    ? rows.map((entry) =>
        entry.id === WINDOWS ? { ...entry, lastScanStatus: PkiDiscoveryScanStatus.Running } : entry
      )
    : rows;

const RUNNING_SCAN = scan("5b0e2c41-c1", WINDOWS, 0.1, PkiDiscoveryScanStatus.Running, [0, 0, 0]);

const scansIn = (scenario: Scenario, rows: TPkiDiscoveryScan[]) =>
  scenario === "scan-running" ? [RUNNING_SCAN, ...rows] : rows;

const DEMO_SCAN_MS = 4000;

const DAY_SECONDS = 24 * 60 * 60;

// The server's rule: only a completed run that read every target completely starts the 24-hour wait.
const scanTimes = (discoveryId: string, runs: TPkiDiscoveryScan[]) => {
  const completed = runs.filter(
    (run) =>
      run.discoveryConfigId === discoveryId && run.status === PkiDiscoveryScanStatus.Completed
  );
  const newest = (rows: TPkiDiscoveryScan[]) =>
    rows.reduce<string | null>(
      (latest, { completedAt }) =>
        completedAt && (!latest || completedAt > latest) ? completedAt : latest,
      null
    );
  const lastFullScanAt = newest(completed.filter((run) => !run.targetsFailedCount));
  const wait = lastFullScanAt
    ? Math.ceil(DAY_SECONDS - (Date.now() - new Date(lastFullScanAt).getTime()) / 1000)
    : 0;
  return {
    lastScannedAt: newest(completed),
    manualScanAvailableInSeconds: wait > 0 ? wait : null
  };
};

const withScanState = (
  entry: SampleJob,
  rows: SampleJob[],
  runs: TPkiDiscoveryScan[]
): TPkiDiscovery =>
  withManualScanTime({
    ...entry,
    ...scanTimes(entry.id, runs),
    scanInFlight: isPkiDiscoveryScanInFlight(entry.lastScanStatus),
    otherScanInFlight: rows.some(
      (other) => other.id !== entry.id && isPkiDiscoveryScanInFlight(other.lastScanStatus)
    )
  });

const findDiscovery = (rows: SampleJob[], runs: TPkiDiscoveryScan[], discoveryId: string) => {
  const found = rows.find((entry) => entry.id === discoveryId);
  return found ? withScanState(found, rows, runs) : undefined;
};

const listDiscoveries = (
  rows: SampleJob[],
  runs: TPkiDiscoveryScan[],
  { offset, limit, search }: { offset?: number; limit?: number; search?: string }
) => {
  const matching = rows
    .filter((entry) => matches(search, entry.name, entry.description))
    .map((entry) => withScanState(entry, rows, runs));
  return { discoveries: page(matching, offset, limit), totalCount: matching.length };
};

const editConflict = () =>
  new AxiosError("Request failed with status code 409", "ERR_BAD_REQUEST", undefined, undefined, {
    data: {
      statusCode: 409,
      error: "StaleDiscoveryJobEdit",
      message:
        "This discovery job changed after you opened it. Your changes weren't saved. Review the latest version and save again."
    },
    status: 409,
    statusText: "Conflict",
    headers: {},
    config: { headers: new AxiosHeaders() }
  });

const requireDiscovery = (discoveryId: string) => {
  const found = discoveries.get().find((entry) => entry.id === discoveryId);
  if (!found) throw new Error("Discovery job not found");
  return found;
};

const requireInstallation = (installationId: string) => {
  const found = installations.get().find((entry) => entry.id === installationId);
  if (!found) throw new Error("Installation not found");
  return found;
};

export const pkiDiscoveryDemo: PkiDiscoveryAdapter = {
  useSubscription: () => ok({ pkiDiscovery: true } as SubscriptionPlan),
  useDiscoveries: (dto) => {
    const scenario = useScenario();
    const list = (rows: SampleJob[], runs: TPkiDiscoveryScan[]) =>
      listDiscoveries(jobsIn(scenario, rows), runs, dto);
    return {
      ...ok(list(discoveries.use(), scans.use())),
      isFetching: false,
      refetch: async () => ({ data: list(discoveries.get(), scans.get()), error: null })
    };
  },
  useDiscovery: (discoveryId) => {
    const scenario = useScenario();
    const find = (rows: SampleJob[], runs: TPkiDiscoveryScan[]) =>
      findDiscovery(jobsIn(scenario, rows), runs, discoveryId);
    const found = find(discoveries.use(), scans.use());
    return {
      ...(found ? ok(found) : missing()),
      isFetching: false,
      refetch: async () => ({ data: find(discoveries.get(), scans.get()), error: null })
    };
  },
  useLoadDiscovery: () => async (discoveryId) =>
    withScanState(requireDiscovery(discoveryId), discoveries.get(), scans.get()),
  useScanHistory: ({ discoveryId, offset, limit }) => {
    const scenario = useScenario();
    const list = (all: TPkiDiscoveryScan[]) => {
      const rows = scansIn(scenario, all).filter(
        (entry) => entry.discoveryConfigId === discoveryId
      );
      return { scans: page(rows, offset, limit), totalCount: rows.length };
    };
    return {
      ...ok(list(scans.use())),
      isFetching: false,
      refetch: async () => ({ data: list(scans.get()), error: null })
    };
  },
  useWatchScans: () => undefined,
  useInstallations: ({ discoveryId, certificateId, offset, limit, search }) => {
    const list = (all: TPkiInstallation[]) => {
      const rows = all.filter(
        (entry) =>
          (!discoveryId || installationDiscoveries[entry.id]?.includes(discoveryId)) &&
          (!certificateId ||
            entry.certificates?.some((item) => item.certificateId === certificateId)) &&
          matches(
            search,
            entry.name,
            entry.locationDetails.fqdn,
            entry.locationDetails.ipAddress,
            entry.locationDetails.hostname,
            entry.locationDetails.filePath,
            entry.locationDetails.arn
          )
      );
      return { installations: page(rows, offset, limit), totalCount: rows.length };
    };
    return {
      ...ok(list(installations.use())),
      isFetching: false,
      refetch: async () => ({ data: list(installations.get()), error: null })
    };
  },
  useInstallation: ({ installationId }) => {
    const find = (all: TPkiInstallation[]) => all.find((entry) => entry.id === installationId);
    const found = find(installations.use());
    return {
      ...(found ? ok(found) : missing()),
      isFetching: false,
      refetch: async () => ({ data: find(installations.get()), error: null })
    };
  },
  // The sample save finishes its rescan at once.
  useWatchRescan: () => () => undefined,
  useHostConnections: (apps) => ({
    connections: hostConnections.filter((connection) => apps.includes(connection.app)),
    isPending: false,
    error: null
  }),
  useCreateDiscovery: announce("Successfully created discovery job", (dto) => {
    const created = discovery(
      crypto.randomUUID(),
      dto.name,
      dto.discoveryType ?? PkiDiscoveryType.Network,
      dto.targetConfig,
      {
        description: dto.description ?? null,
        isAutoScanEnabled: Boolean(dto.isAutoScanEnabled),
        scanIntervalDays: dto.scanIntervalDays ?? null,
        gatewayId: dto.gatewayId ?? null,
        gatewayPoolId: dto.gatewayPoolId ?? null,
        lastScanStatus: null
      }
    );
    discoveries.update((current) => [created, ...current]);
    return withScanState(created, discoveries.get(), scans.get());
  }),
  useUpdateDiscovery: announce(
    "Successfully updated discovery job",
    ({ discoveryId, expectedEditVersion, ...dto }) => {
      const current = requireDiscovery(discoveryId);
      if (expectedEditVersion !== undefined && expectedEditVersion !== current.editVersion)
        throw editConflict();
      const updated: SampleJob = {
        ...current,
        ...Object.fromEntries(Object.entries(dto).filter(([, value]) => value !== undefined)),
        connections: dto.targetConfig?.connectionIds
          ? connectionsFor(dto.targetConfig.connectionIds)
          : current.connections,
        updatedAt: new Date().toISOString(),
        editVersion: crypto.randomUUID()
      };
      discoveries.update((rows) =>
        rows.map((entry) => (entry.id === discoveryId ? updated : entry))
      );
      return withScanState(updated, discoveries.get(), scans.get());
    }
  ),
  useDeleteDiscovery: announce("Successfully deleted discovery job", ({ discoveryId }) => {
    const current = requireDiscovery(discoveryId);
    discoveries.update((rows) => rows.filter((entry) => entry.id !== discoveryId));
    return withScanState(current, discoveries.get(), scans.get());
  }),
  useTriggerScan: announce("Scan triggered successfully", ({ discoveryId }) => {
    const job = requireDiscovery(discoveryId);
    const lastRun = scans.get().find((entry) => entry.discoveryConfigId === discoveryId);
    const run = scan(
      crypto.randomUUID(),
      discoveryId,
      0,
      PkiDiscoveryScanStatus.Running,
      [0, 0, 0]
    );
    const updateJob = (change: Partial<SampleJob>) =>
      discoveries.update((rows) =>
        rows.map((entry) => (entry.id === discoveryId ? { ...entry, ...change } : entry))
      );
    updateJob({ lastScanStatus: PkiDiscoveryScanStatus.Running, lastScanMessage: null });
    scans.update((rows) => [run, ...rows]);
    setTimeout(() => {
      const completedAt = new Date().toISOString();
      updateJob({
        lastScanStatus: PkiDiscoveryScanStatus.Completed,
        lastScanMessage: job.lastScanMessage
      });
      scans.update((rows) =>
        rows.map((entry) =>
          entry.id === run.id
            ? {
                ...entry,
                status: PkiDiscoveryScanStatus.Completed,
                completedAt,
                targetsScannedCount: lastRun?.targetsScannedCount ?? 1,
                targetsFailedCount: lastRun?.targetsFailedCount ?? 0,
                scannedTargets: lastRun?.scannedTargets,
                errorMessage: job.lastScanMessage,
                certificatesFoundCount: job.certificatesFound,
                installationsFoundCount: job.installationsFound
              }
            : entry
        )
      );
    }, DEMO_SCAN_MS);
    return { message: "Scan triggered" };
  }),
  useUpdateInstallation: announce(
    ({ keystorePassword }) =>
      keystorePassword === undefined
        ? "Successfully updated installation"
        : "Password saved. Rescanning this file.",
    ({ installationId, name, keystorePassword }) => {
      const current = requireInstallation(installationId);
      const updated: TPkiInstallation = {
        ...current,
        name: name === undefined ? current.name : name || null,
        ...(keystorePassword !== undefined && {
          hasKeystorePassword: true,
          metadata: {
            ...current.metadata,
            keystoreStatus: PkiKeystoreStatus.Readable,
            lastCheckedAt: new Date().toISOString()
          }
        })
      };
      installations.update((rows) =>
        rows.map((entry) => (entry.id === installationId ? updated : entry))
      );
      return updated;
    }
  ),
  useDeleteInstallation: announce("Successfully deleted installation", ({ installationId }) => {
    const current = requireInstallation(installationId);
    installations.update((rows) => rows.filter((entry) => entry.id !== installationId));
    return current;
  })
};
