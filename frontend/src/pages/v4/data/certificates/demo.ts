import { createMongoAbility } from "@casl/ability";
import { useRouterState } from "@tanstack/react-router";
import FileSaver from "file-saver";

import {
  ProjectPermissionCertificateActions,
  type ProjectPermissionSet,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { MS_APPLICATION_POLICIES_OID } from "@app/helpers/certificateConstants";
import type { TCertificateActionRequestData } from "@app/hooks/api/approvalRequests/types";
import { ActorType } from "@app/hooks/api/auditLogs/enums";
import { CaStatus, CaType, InternalCaType } from "@app/hooks/api/ca/enums";
import {
  DigiCertCaPurpose,
  type TInternalCertificateAuthority,
  type TUnifiedCertificateAuthority
} from "@app/hooks/api/ca/types";
import type {
  TCertificateInventoryView,
  TListInventoryViewsResponse,
  TSystemView
} from "@app/hooks/api/certificateInventoryViews/types";
import {
  EnrollmentType,
  IssuerType,
  type TCertificateProfile
} from "@app/hooks/api/certificateProfiles/types";
import { isPqcAlgorithm } from "@app/hooks/api/certificates/constants";
import {
  CertExtendedKeyUsage,
  CertificateRequestStatus,
  CertKeyAlgorithm,
  CertKeyUsage,
  CertificateChangeVia,
  CertSource,
  CertStatus,
  CrlReason
} from "@app/hooks/api/certificates/enums";
import {
  CertificateDeletionStatus,
  CertificateRevocationStatus,
  type TCertificate,
  type TDashboardDistribution,
  type TDashboardStats,
  type TDeleteCertResponse,
  type TRevokeCertResponse
} from "@app/hooks/api/certificates/types";
import { SigningAlgorithm } from "@app/hooks/api/cmeks/types";
import { OrderByDirection } from "@app/hooks/api/generic/types";
import {
  PkiInstallationLocationType,
  PkiInstallationType,
  type TPkiInstallation
} from "@app/hooks/api/pkiDiscovery/types";
import { MAX_SIGNING_ACTIVITY_SIGNERS } from "@app/hooks/api/signers/constants";
import {
  SignerKeyAlgorithm,
  SignerStatus,
  SigningActivityOrderBy,
  SigningActorType,
  SigningOperationStatus,
  type TGetSigningActivityTrendDTO,
  type TSigner,
  type TSigningOperation
} from "@app/hooks/api/signers/types";

import {
  onDemoCertificateActionApproved,
  requestDemoDeletion,
  requestDemoRevocation
} from "../approval-requests/demo";
import { useDemoCreatedCas } from "../certificate-authorities/demo";
import { createFixtureStore, fixtureMutation } from "../fixture-store";
import { demoApplications, demoCertificateRequests } from "../pki-applications/demo-store";
import { demoCertificateProfiles } from "../pki-policies/demo";
import type { CertificatesAdapter } from "./contract";
import { mockStatusHistory } from "./status-history.mock";

const projectId = "internal-pki";
const applicationName = (applicationId?: string | null) =>
  demoApplications.get().find((entry) => entry.id === applicationId)?.name;
const day = (offset: number) => new Date(Date.now() + offset * 864e5).toISOString();

// The demo's signed-in user, who makes every change done through the demo UI.
const demoChangeByMe = {
  actorType: ActorType.USER,
  actorId: "u-sarah",
  actorName: "Sarah Lin",
  via: CertificateChangeVia.Ui
};

const authority = (
  id: string,
  name: string,
  type: InternalCaType,
  notAfter: string,
  parentCaId?: string
): TInternalCertificateAuthority => ({
  id,
  projectId,
  type: CaType.INTERNAL,
  status: CaStatus.ACTIVE,
  name,
  enableDirectIssuance: true,
  hasDeleteProtection: false,
  configuration: {
    type,
    commonName: name,
    organization: "Acme Corp",
    ou: "Security",
    country: "CA",
    province: "British Columbia",
    locality: "Vancouver",
    maxPathLength: type === InternalCaType.ROOT ? -1 : 0,
    keyAlgorithm: CertKeyAlgorithm.ECDSA_P384,
    notAfter,
    parentCaId
  }
});

const authorities = [
  authority(
    "8d2f4c61-3a7e-4b19-9f05-c6e1a2b7d438",
    "Acme Issuing CA G2",
    InternalCaType.INTERMEDIATE,
    "2030-04-01T00:00:00Z",
    "1b7e9a30-5c4d-4f82-a6e3-0d9f2c8b5e71"
  ),
  authority(
    "1b7e9a30-5c4d-4f82-a6e3-0d9f2c8b5e71",
    "Acme Internal Root CA",
    InternalCaType.ROOT,
    "2036-01-09T00:00:00Z"
  )
];
const [issuing, root] = authorities;

const codeSigningAuthorities: TUnifiedCertificateAuthority[] = [
  {
    id: "f2c6a9d4-1b8e-4e73-9a05-7d3b6c1e8f20",
    projectId,
    type: CaType.DIGICERT,
    status: CaStatus.ACTIVE,
    name: "DigiCert Code Signing",
    enableDirectIssuance: true,
    hasDeleteProtection: false,
    configuration: {
      appConnectionId: "digicert-certcentral",
      organizationId: 1184302,
      productNameId: "code_signing_ev",
      purpose: DigiCertCaPurpose.CodeSigning
    }
  },
  {
    id: "6a3e9c12-4f7d-4a58-b1e6-0c8d2f5a9b34",
    projectId,
    type: CaType.ADCS,
    status: CaStatus.ACTIVE,
    name: "Acme Corp Enterprise CA",
    enableDirectIssuance: true,
    hasDeleteProtection: false,
    configuration: { appConnectionId: "adcs-corp", caName: "Acme Corp Enterprise CA" }
  }
];

const profile = (
  id: string,
  slug: string,
  enrollmentType: EnrollmentType,
  caId: string
): TCertificateProfile => ({
  id,
  projectId,
  caId,
  certificatePolicyId: `policy-${slug}`,
  slug,
  enrollmentType,
  issuerType: IssuerType.CA,
  createdAt: "2025-09-01T00:00:00Z",
  updatedAt: "2025-09-01T00:00:00Z"
});

const profiles = [
  profile("4a6c2e81-0b3d-4f57-8e19-7d2a5c0f3b64", "tls-server", EnrollmentType.API, issuing.id),
  profile("b9e03d57-6f21-4c8a-91d4-2e7b8a6c0f15", "mtls-client", EnrollmentType.EST, issuing.id),
  profile("e2c75a19-8d40-4b6e-a3f2-5c1d9e0b7a28", "code-signing", EnrollmentType.API, root.id)
];
const [tlsServer, mtlsClient, codeSigning] = profiles;

const usages: Record<string, Pick<TCertificate, "keyUsages" | "extendedKeyUsages">> = {
  [tlsServer.id]: {
    keyUsages: [CertKeyUsage.DIGITAL_SIGNATURE, CertKeyUsage.KEY_ENCIPHERMENT],
    extendedKeyUsages: [CertExtendedKeyUsage.SERVER_AUTH]
  },
  [mtlsClient.id]: {
    keyUsages: [CertKeyUsage.DIGITAL_SIGNATURE, CertKeyUsage.KEY_ENCIPHERMENT],
    extendedKeyUsages: [CertExtendedKeyUsage.CLIENT_AUTH]
  },
  [codeSigning.id]: {
    keyUsages: [CertKeyUsage.DIGITAL_SIGNATURE],
    extendedKeyUsages: [CertExtendedKeyUsage.CODE_SIGNING]
  }
};

const demoOrderIds: Record<string, string> = {
  "0f6b2d84-1e9a-4c37-b5d2-8a3e7c1f9d06": "9a1c3e5f-7b2d-4e6a-8c0f-1d3b5a7c9e01",
  "6c1e8a3f-4b2d-4f90-8e75-d03a9b6c2e41": "9a1c3e5f-7b2d-4e6a-8c0f-1d3b5a7c9e02",
  "d84c1b6e-2f73-4a95-b0e8-7c5a3d9f1e26": "9a1c3e5f-7b2d-4e6a-8c0f-1d3b5a7c9e03",
  "8e4a1c07-2b9d-4f63-a5e0-6d3c9f1b7a42": "9a1c3e5f-7b2d-4e6a-8c0f-1d3b5a7c9e04"
};

const certificate = (
  id: string,
  commonName: string,
  altNames: string[],
  serialNumber: string,
  issuedDaysAgo: number,
  expiresInDays: number,
  issuedBy: TCertificateProfile,
  keyAlgorithm: CertKeyAlgorithm,
  extra: Partial<TCertificate> = {}
): TCertificate => {
  const ca = authorities.find((entry) => entry.id === issuedBy.caId) ?? issuing;
  return {
    id,
    caId: ca.id,
    caName: ca.name,
    profileId: issuedBy.id,
    profileName: issuedBy.slug,
    enrollmentType: issuedBy.enrollmentType,
    status: CertStatus.ACTIVE,
    friendlyName: commonName,
    commonName,
    subjectAltNames: altNames.join(", "),
    altNames: altNames.join(", "),
    serialNumber,
    notBefore: day(-issuedDaysAgo),
    notAfter: day(expiresInDays),
    ...usages[issuedBy.id],
    keyAlgorithm,
    signatureAlgorithm: keyAlgorithm.startsWith("RSA") ? "RSA-SHA256" : "ECDSA-SHA384",
    subject: {
      commonName,
      organization: "Acme Corp",
      organizationalUnit: "Platform",
      locality: "Vancouver",
      state: "British Columbia",
      country: "CA"
    },
    basicConstraints: { isCA: false },
    hasPrivateKey: true,
    source: CertSource.Issued,
    orderId: demoOrderIds[id] ?? id,
    applicationId: demoApplications.get().find((entry) => entry.name === extra.applicationName)?.id,
    ...extra
  };
};

const store = createFixtureStore<TCertificate[]>([
  certificate(
    "0f6b2d84-1e9a-4c37-b5d2-8a3e7c1f9d06",
    "api.acme.dev",
    ["api.acme.dev", "api-internal.acme.dev"],
    "4F:A1:9C:2B:7E:11:D0:E2",
    281,
    84,
    tlsServer,
    CertKeyAlgorithm.RSA_2048,
    {
      applicationName: "payments-api",
      renewBeforeDays: 30,
      metadata: [
        { key: "team", value: "payments" },
        { key: "env", value: "production" },
        { key: "cost-center", value: "cc-4410" }
      ]
    }
  ),
  certificate(
    "6c1e8a3f-4b2d-4f90-8e75-d03a9b6c2e41",
    "payments.acme.dev",
    ["payments.acme.dev", "checkout.acme.dev", "webhooks.acme.dev"],
    "61:0B:E4:93:5A:C7:28:4D",
    352,
    13,
    tlsServer,
    CertKeyAlgorithm.RSA_2048,
    { applicationName: "payments-api" }
  ),
  certificate(
    "a3d97f02-5e6b-4c18-9a4f-1b8e2c7d6053",
    "grpc.platform-core.internal",
    ["grpc.platform-core.internal"],
    "2C:88:F1:06:B3:9E:47:5A",
    83,
    7,
    mtlsClient,
    CertKeyAlgorithm.ECDSA_P256,
    {
      applicationName: "platform-core",
      renewBeforeDays: 7,
      renewedFromCertificateId: "7b3a0e5d-9c81-4f26-a4d7-3e2c8b5f0a19",
      metadata: [{ key: "team", value: "platform" }]
    }
  ),
  certificate(
    "d84c1b6e-2f73-4a95-b0e8-7c5a3d9f1e26",
    "dashboard.acme.dev",
    ["dashboard.acme.dev", "app.acme.dev"],
    "7D:3E:20:AF:C4:59:1B:86",
    50,
    40,
    { ...tlsServer, enrollmentType: EnrollmentType.ACME },
    CertKeyAlgorithm.ECDSA_P256,
    { applicationName: "web-dashboard", renewBeforeDays: 30 }
  ),
  certificate(
    "2e5f8c97-0a4b-4d61-8f3c-9b7d1e6a2c58",
    "*.edge.acme.dev",
    ["*.edge.acme.dev", "edge.acme.dev"],
    "0A:5F:C2:71:E8:34:99:D3",
    63,
    27,
    { ...tlsServer, enrollmentType: EnrollmentType.ACME },
    CertKeyAlgorithm.ECDSA_P256,
    { renewBeforeDays: 30, source: CertSource.Discovered }
  ),
  certificate(
    "7b3a0e5d-9c81-4f26-a4d7-3e2c8b5f0a19",
    "kafka-broker-1.platform-core.internal",
    ["kafka-broker-1.platform-core.internal"],
    "93:C0:4A:1E:6B:F2:58:07",
    325,
    40,
    mtlsClient,
    CertKeyAlgorithm.RSA_4096,
    {
      applicationName: "platform-core",
      status: CertStatus.RENEWED,
      renewedByCertificateId: "a3d97f02-5e6b-4c18-9a4f-1b8e2c7d6053",
      renewedAt: day(-5),
      renewedByActorType: ActorType.IDENTITY,
      renewedByActorId: "4e1c9a72-0b3d-4f85-9a26-7d5e8c1b3f40",
      renewedByActorName: "platform-terraform",
      renewedVia: CertificateChangeVia.Terraform
    }
  ),
  certificate(
    "c56e2a18-7d9f-4b03-8e61-4a0b5c3d9f72",
    "release-signer",
    [],
    "B7:12:6D:E0:43:8A:F9:21",
    226,
    505,
    codeSigning,
    CertKeyAlgorithm.ECDSA_P384,
    {
      customExtensions: [
        { oid: "1.3.6.1.4.1.311.20.2", critical: false, value: "CodeSigning" },
        { oid: "1.2.3.4.5", critical: true, value: "ok" }
      ]
    }
  ),
  certificate(
    "93f1d7a4-6b2e-4c58-a0d9-5e8c2b7a1f36",
    "vault-agent.acme.dev",
    ["vault-agent.acme.dev"],
    "5E:A9:03:D7:2F:C1:6B:48",
    129,
    236,
    mtlsClient,
    CertKeyAlgorithm.RSA_2048,
    { source: CertSource.Imported }
  ),
  certificate(
    "5d8b4f20-3c6a-4e17-9b52-0f7e1a8d3c64",
    "legacy-billing.acme.dev",
    ["legacy-billing.acme.dev"],
    "18:F4:B2:9D:60:E5:3C:7A",
    263,
    102,
    tlsServer,
    CertKeyAlgorithm.RSA_2048,
    {
      status: CertStatus.REVOKED,
      revokedAt: day(-12),
      revocationReason: 4,
      revokedByActorType: ActorType.USER,
      revokedByActorId: "u-marcus",
      revokedByActorName: "Marcus Okonkwo",
      revokedVia: CertificateChangeVia.Ui
    }
  ),
  certificate(
    "e0a6c3b9-8f14-4d72-b6e5-2c9a7d0f4b83",
    "staging.acme.dev",
    ["staging.acme.dev", "staging-api.acme.dev"],
    "C3:7B:55:0E:A2:19:D8:F4",
    97,
    -7,
    { ...tlsServer, enrollmentType: EnrollmentType.ACME },
    CertKeyAlgorithm.ECDSA_P256,
    { status: CertStatus.EXPIRED }
  ),
  certificate(
    "8e4a1c07-2b9d-4f63-a5e0-6d3c9f1b7a42",
    "pq-gateway.acme.dev",
    ["pq-gateway.acme.dev"],
    "A4:2D:91:6F:0C:B8:E3:57",
    20,
    25,
    tlsServer,
    CertKeyAlgorithm.ML_DSA_65,
    { applicationName: "platform-core", renewBeforeDays: 10 }
  ),
  certificate(
    "4c9e2b71-0d8f-4a36-b5e1-9f7a3c6d2e80",
    "settlement-reconciliation-batch-worker.eu-central-1.payments-platform.internal.acme.dev",
    [
      "settlement-reconciliation-batch-worker.eu-central-1.payments-platform.internal.acme.dev",
      "settlement-reconciliation-batch-worker-canary.eu-central-1.payments-platform.internal.acme.dev"
    ],
    "3B:E7:0C:5A:92:D1:6F:48",
    41,
    49,
    tlsServer,
    CertKeyAlgorithm.RSA_3072,
    {
      metadata: [
        { key: "owner", value: "settlement-reconciliation-platform-oncall@acme.dev" },
        { key: "compliance-scope", value: "pci-dss-v4.0.1-cardholder-data-environment" },
        { key: "runbook", value: "https://runbooks.acme.dev/payments/settlement/reconciliation" },
        { key: "env", value: "production" },
        { key: "pending-review", value: "" }
      ]
    }
  ),
  certificate(
    "b7d04e19-6a2c-4f85-93e0-1c8b5d7a4f62",
    "vpn.legacy-office.acme.dev",
    ["vpn.legacy-office.acme.dev"],
    "0E:44:A9:7B:1D:C3:58:F2",
    190,
    175,
    tlsServer,
    CertKeyAlgorithm.RSA_2048,
    {
      caId: "",
      caName: null,
      profileId: undefined,
      profileName: null,
      enrollmentType: null,
      orderId: undefined,
      hasPrivateKey: false,
      source: CertSource.Discovered,
      discoveryMetadata: {
        issuerCommonName: "DigiCert Global G2 TLS RSA SHA256 2020 CA1",
        issuerOrganization: "DigiCert Inc"
      }
    }
  ),
  certificate(
    "c9fee334-9aed-4378-9332-48bd9a089e37",
    "dc01.corp.acme.dev",
    ["dc01.corp.acme.dev", "corp.acme.dev"],
    "6A:D2:0F:93:4C:B1:E7:25",
    45,
    320,
    tlsServer,
    CertKeyAlgorithm.RSA_2048,
    {
      extendedKeyUsages: [
        CertExtendedKeyUsage.KDC_AUTH,
        CertExtendedKeyUsage.SMART_CARD_LOGON,
        CertExtendedKeyUsage.SERVER_AUTH,
        CertExtendedKeyUsage.CLIENT_AUTH
      ],
      customExtensions: [
        {
          oid: MS_APPLICATION_POLICIES_OID,
          critical: false,
          value: "MDEwCQYHKwYBBQIDBTAMBgorBgEEAYI3FAICMAoGCCsGAQUFBwMBMAoGCCsGAQUFBwMC",
          displayValue: "1.3.6.1.5.2.3.5,1.3.6.1.4.1.311.20.2.2,1.3.6.1.5.5.7.3.1,1.3.6.1.5.5.7.3.2"
        }
      ]
    }
  )
]);

const installation = (
  id: string,
  name: string,
  type: PkiInstallationType,
  locationDetails: TPkiInstallation["locationDetails"],
  seenHoursAgo: number
): TPkiInstallation => ({
  id,
  projectId,
  locationType: PkiInstallationLocationType.Network,
  locationDetails,
  locationFingerprint: id,
  name,
  type,
  metadata: null,
  lastSeenAt: new Date(Date.now() - seenHoursAgo * 36e5).toISOString(),
  createdAt: day(-30),
  updatedAt: day(-1)
});

const installations = [
  installation(
    "f4b81c2e-7a3d-4e60-95b8-1d6c0e2a7f39",
    "lb-prod-1",
    PkiInstallationType.LoadBalancer,
    { ipAddress: "10.0.4.12", port: 443, gatewayName: "prod-us-east" },
    2
  ),
  installation(
    "3a9e5d71-0c8b-4f24-a6d3-7e2b1f9c5a08",
    "ingress-nginx",
    PkiInstallationType.Container,
    {
      fqdn: "ingress.prod-us-east.acme.internal",
      port: 443,
      gatewayName: "prod-us-east"
    },
    5
  )
];

const keySize = (algorithm?: string | null) => Number(algorithm?.match(/(\d+)/)?.[1] ?? 0);
const asList = (value?: string | string[]) =>
  typeof value === "string" ? value.split(",") : (value ?? []);
const within = (value: string, from?: Date, to?: Date) =>
  (!from || new Date(value) >= from) && (!to || new Date(value) <= to);
const result = <T>(data: T) => ({ data, isPending: false, error: null });

const distribution = (
  certs: TCertificate[],
  key: (cert: TCertificate) => { id?: string; label: string }
): TDashboardDistribution[] => {
  const groups = new Map<string, TDashboardDistribution>();
  certs.forEach((cert) => {
    const { id, label } = key(cert);
    const group = groups.get(label) ?? { id, label, count: 0 };
    groups.set(label, { ...group, count: group.count + 1 });
  });
  return [...groups.values()];
};

const bucketCounts = (labels: string[], values: string[]) =>
  labels.map((bucket) => ({ bucket, count: values.filter((value) => value === bucket).length }));

const expirationBucket = (cert: TCertificate) => {
  const days = (new Date(cert.notAfter).getTime() - Date.now()) / 864e5;
  if (days < 0) return "expired";
  if (days <= 7) return "0-7d";
  if (days <= 30) return "8-30d";
  if (days <= 60) return "31-60d";
  if (days <= 90) return "61-90d";
  return "90d+";
};

const validityBucket = (cert: TCertificate) => {
  const days = (new Date(cert.notAfter).getTime() - new Date(cert.notBefore).getTime()) / 864e5;
  if (days >= 200) return ">=200d";
  if (days >= 100) return "100-199d";
  if (days >= 48) return "48-99d";
  return "<=47d";
};

const periodKeys = (range = "30d") => {
  const days = { "7d": 7, "30d": 30, "6m": 180 }[range] ?? 30;
  const monthly = days > 30;
  const now = new Date();
  const cursor = new Date();
  cursor.setDate(cursor.getDate() - days);
  if (monthly) cursor.setDate(1);
  const keys: string[] = [];
  while (cursor <= now) {
    keys.push(cursor.toISOString().slice(0, monthly ? 7 : 10));
    if (monthly) cursor.setMonth(cursor.getMonth() + 1);
    else cursor.setDate(cursor.getDate() + 1);
  }
  return { keys, scale: monthly ? 24 : 1 };
};

const wave = (index: number, seed: number, peak: number) =>
  Math.round(((Math.sin(index * 0.6 + seed) + 1) / 2) * peak);

const useBaseDemoDashboardStats = (): TDashboardStats => {
  const certs = store.use().filter((cert) => !cert.deletedAt);
  const count = (status: CertStatus) => certs.filter((cert) => cert.status === status).length;
  const expiringSoon = certs.filter(
    (cert) =>
      cert.status === CertStatus.ACTIVE &&
      new Date(cert.notAfter).getTime() - Date.now() <= 30 * 864e5
  );
  return {
    totals: {
      total: certs.length,
      active: count(CertStatus.ACTIVE),
      renewed: count(CertStatus.RENEWED),
      expiringSoon: expiringSoon.length,
      expired: count(CertStatus.EXPIRED),
      revoked: count(CertStatus.REVOKED)
    },
    expiringSoonNoAutoRenewal: expiringSoon.filter((cert) => !cert.renewBeforeDays).length,
    expiredNotRenewed: count(CertStatus.EXPIRED),
    distributions: {
      byEnrollmentMethod: distribution(certs, (cert) => ({
        label: cert.enrollmentType ?? "Other"
      })),
      byAlgorithm: distribution(certs, (cert) => ({ label: cert.keyAlgorithm ?? "Unknown" })),
      byCA: distribution(certs, (cert) => ({ id: cert.caId, label: cert.caName ?? "Unknown" })),
      byStatus: distribution(certs, (cert) => ({ label: cert.status }))
    },
    expirationBuckets: bucketCounts(
      ["expired", "0-7d", "8-30d", "31-60d", "61-90d", "90d+"],
      certs.filter((cert) => cert.status === CertStatus.ACTIVE).map(expirationBucket)
    ),
    validityBuckets: bucketCounts(
      [">=200d", "100-199d", "48-99d", "<=47d"],
      certs
        .filter(
          (cert) =>
            cert.status === CertStatus.ACTIVE &&
            cert.extendedKeyUsages?.includes(CertExtendedKeyUsage.SERVER_AUTH)
        )
        .map(validityBucket)
    )
  };
};

const STRESSED_DASHBOARD: TDashboardStats = {
  totals: {
    total: 1_284_903,
    active: 1_047_210,
    renewed: 61_884,
    expiringSoon: 38_517,
    expired: 128_402,
    revoked: 47_407
  },
  expiringSoonNoAutoRenewal: 21_906,
  expiredNotRenewed: 96_311,
  distributions: {
    byEnrollmentMethod: [
      { label: "api", count: 904_211 },
      { label: "acme", count: 201_884 },
      { label: "scep", count: 96_120 },
      { label: "est", count: 52_004 },
      { label: "microsoft-autoenrollment", count: 30_684 }
    ],
    byAlgorithm: [
      { label: "RSA_2048", count: 812_440 },
      { label: "EC_prime256v1", count: 301_118 },
      { label: "RSA_4096", count: 96_405 },
      { label: "RSA_3072", count: 51_220 },
      { label: "EC_secp384r1", count: 18_903 },
      { label: "ML_DSA_65", count: 4_817 }
    ],
    byCA: [
      { label: "acme-production-issuing-intermediate-ca-us-east-1-2026", count: 611_204 },
      { label: "corp-intune-device-enrollment-intermediate", count: 402_118 },
      { label: "internal-services-mtls-issuing-ca", count: 180_411 },
      { label: "legacy-root-2019", count: 91_170 }
    ],
    byStatus: []
  },
  expirationBuckets: [
    { bucket: "0-7d", count: 9_204 },
    { bucket: "8-30d", count: 29_313 },
    { bucket: "31-60d", count: 88_104 },
    { bucket: "61-90d", count: 120_446 },
    { bucket: "90d+", count: 800_143 }
  ],
  validityBuckets: [
    { bucket: ">=200d", count: 640_115 },
    { bucket: "100-199d", count: 220_408 },
    { bucket: "48-99d", count: 120_337 },
    { bucket: "<=47d", count: 66_350 }
  ]
};

const OPTIMAL_DASHBOARD: TDashboardStats = {
  totals: {
    total: 10_743,
    active: 1_514,
    renewed: 273,
    expiringSoon: 811,
    expired: 8_548,
    revoked: 408
  },
  expiringSoonNoAutoRenewal: 342,
  expiredNotRenewed: 6_120,
  distributions: {
    byEnrollmentMethod: [
      { label: "api", count: 9_489 },
      { label: "Other", count: 775 },
      { label: "acme", count: 241 },
      { label: "scep", count: 194 },
      { label: "est", count: 43 },
      { label: "microsoft-autoenrollment", count: 1 }
    ],
    byAlgorithm: [
      { label: "RSA_2048", count: 9_045 },
      { label: "EC_prime256v1", count: 934 },
      { label: "RSA_3072", count: 153 },
      { label: "RSA_4096", count: 90 },
      { label: "Unknown", count: 521 }
    ],
    byCA: [
      { label: "inter-intune", count: 1_612 },
      { label: "pr7543-root", count: 1_519 },
      { label: "acme-issuing", count: 4_210 },
      { label: "internal-mtls", count: 3_402 }
    ],
    byStatus: []
  },
  expirationBuckets: [
    { bucket: "0-7d", count: 96 },
    { bucket: "8-30d", count: 715 },
    { bucket: "31-60d", count: 240 },
    { bucket: "61-90d", count: 188 },
    { bucket: "90d+", count: 275 }
  ],
  validityBuckets: [
    { bucket: ">=200d", count: 804 },
    { bucket: "100-199d", count: 402 },
    { bucket: "48-99d", count: 211 },
    { bucket: "<=47d", count: 97 }
  ]
};

const EMPTY_DASHBOARD: TDashboardStats = {
  totals: { total: 0, active: 0, renewed: 0, expiringSoon: 0, expired: 0, revoked: 0 },
  expiringSoonNoAutoRenewal: 0,
  expiredNotRenewed: 0,
  distributions: { byEnrollmentMethod: [], byAlgorithm: [], byCA: [], byStatus: [] },
  expirationBuckets: [],
  validityBuckets: []
};

const DASHBOARD_SCENARIOS = ["fixtures", "empty", "optimal", "stressed"] as const;

const useDashboardScenario = () =>
  useRouterState({
    select: (state) => {
      const value = (state.location.search as { dashboard?: unknown }).dashboard;
      return DASHBOARD_SCENARIOS.find((option) => option === value) ?? "fixtures";
    }
  });

const useDemoDashboardStats = () => {
  const scenario = useDashboardScenario();
  const stats = useBaseDemoDashboardStats();
  if (scenario === "empty") return EMPTY_DASHBOARD;
  if (scenario === "optimal") return OPTIMAL_DASHBOARD;
  if (scenario === "stressed") return STRESSED_DASHBOARD;
  return stats;
};

const signers: TSigner[] = [
  {
    id: "5b1f7c3a-8e2d-4a69-b0c4-9d6e3f2a1b85",
    projectId,
    name: "release-signer",
    description: "Signs production release artifacts",
    status: SignerStatus.Active,
    certificateId: "c56e2a18-7d9f-4b03-8e61-4a0b5c3d9f72",
    keyAlgorithm: SignerKeyAlgorithm.ECDSA_P384,
    lastSignedAt: day(-1),
    createdAt: day(-226),
    updatedAt: day(-1)
  },
  {
    id: "c3a8e041-6d7b-4f12-9e5c-2b4f8a0d6e93",
    projectId,
    name: "firmware-signer",
    description: "Signs device firmware images",
    status: SignerStatus.Active,
    keyAlgorithm: SignerKeyAlgorithm.RSA_4096,
    lastSignedAt: day(-2),
    createdAt: day(-180),
    updatedAt: day(-2)
  },
  {
    id: "8d27b4e1-3c90-4f5a-a6d8-1e7b9c2f4a06",
    projectId,
    name: "container-signer",
    description: "Signs container images pushed to the registry",
    status: SignerStatus.Active,
    keyAlgorithm: SignerKeyAlgorithm.ECDSA_P256,
    lastSignedAt: day(-1),
    createdAt: day(-120),
    updatedAt: day(-1)
  },
  {
    id: "f4e9a2c6-1b38-4d7e-9c05-6a3b8d1e7f29",
    projectId,
    name: "windows-driver-signer",
    description: "Signs Windows kernel drivers",
    status: SignerStatus.Active,
    keyAlgorithm: SignerKeyAlgorithm.RSA_4096,
    lastSignedAt: day(-6),
    createdAt: day(-90),
    updatedAt: day(-6)
  }
];

const signingOperations: TSigningOperation[] = signers.flatMap((signer, signerIndex) =>
  Array.from({ length: 90 }, (_, daysAgo) =>
    Array.from({ length: wave(daysAgo, signerIndex * 2, 3) }, (__, index) => ({
      id: `${signer.id.slice(0, 8)}-${daysAgo}-${index}`,
      signerId: signer.id,
      projectId,
      status:
        (daysAgo + index + signerIndex) % 9 === 0
          ? SigningOperationStatus.Failed
          : SigningOperationStatus.Success,
      signingAlgorithm:
        signer.keyAlgorithm === SignerKeyAlgorithm.RSA_4096
          ? SigningAlgorithm.RSASSA_PKCS1_V1_5_SHA_256
          : SigningAlgorithm.ECDSA_SHA_384,
      dataHash: `sha256:${(daysAgo * 7919 + index).toString(16).padStart(8, "0")}`,
      actorType: SigningActorType.Identity,
      actorId: "ci-release-bot",
      actorName: "ci-release-bot",
      createdAt: new Date(Date.now() - (daysAgo * 24 + index * 3) * 36e5).toISOString()
    }))
  ).flat()
);

const activityDays: Record<TGetSigningActivityTrendDTO["range"], number> = {
  "7d": 7,
  "30d": 30,
  "6m": 180
};

const signingActivity = (range: TGetSigningActivityTrendDTO["range"], signerIds?: string[]) => {
  const daily = range !== "6m";
  const periodOf = (date: Date) => date.toISOString().slice(0, daily ? 10 : 7);
  const cursor = new Date();
  cursor.setUTCDate(cursor.getUTCDate() - activityDays[range] + 1);
  cursor.setUTCHours(0, 0, 0, 0);
  if (!daily) cursor.setUTCDate(1);
  const periods: string[] = [];
  while (cursor <= new Date()) {
    periods.push(periodOf(cursor));
    if (daily) cursor.setUTCDate(cursor.getUTCDate() + 1);
    else cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  const first = periods[0];
  const operations = signingOperations
    .filter((operation) => !signerIds?.length || signerIds.includes(operation.signerId))
    .map((operation) => ({ ...operation, period: periodOf(new Date(operation.createdAt)) }))
    .filter((operation) => operation.period >= first);
  return { periods, operations };
};

const projectPermission = {
  permission: createMongoAbility<ProjectPermissionSet>([
    {
      action: ProjectPermissionCertificateActions.Read,
      subject: ProjectPermissionSub.Certificates
    }
  ]),
  memberships: [{ roles: [{ role: "admin" }] }]
};

const DEMO_PEM = "demo certificate body";

const ttlDays = (ttl?: string) => {
  const match = ttl?.match(/^(\d+)([dhmy])$/);
  if (!match) return 90;
  const value = Number(match[1]);
  return { h: Math.max(1, Math.round(value / 24)), d: value, m: value * 30, y: value * 365 }[
    match[2] as "h" | "d" | "m" | "y"
  ];
};

const demoSerial = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join(":");

const add = (cert: TCertificate) => {
  store.update((certs) => [cert, ...certs]);
  return cert;
};

const issuedResponse = (cert: TCertificate) => ({
  certificate: DEMO_PEM,
  issuingCaCertificate: DEMO_PEM,
  certificateChain: DEMO_PEM,
  serialNumber: cert.serialNumber,
  certificateId: cert.id
});

const change = (id: string, patch: Partial<TCertificate>) => {
  store.update((certs) => certs.map((cert) => (cert.id === id ? { ...cert, ...patch } : cert)));
  return store.get().find((cert) => cert.id === id)!;
};

export const demoCertificates = store;

const revocationReasonCodes: Record<CrlReason, number> = {
  [CrlReason.UNSPECIFIED]: 0,
  [CrlReason.KEY_COMPROMISE]: 1,
  [CrlReason.CA_COMPROMISE]: 2,
  [CrlReason.AFFILIATION_CHANGED]: 3,
  [CrlReason.SUPERSEDED]: 4,
  [CrlReason.CESSATION_OF_OPERATION]: 5,
  [CrlReason.CERTIFICATE_HOLD]: 6,
  [CrlReason.PRIVILEGE_WITHDRAWN]: 9,
  [CrlReason.A_A_COMPROMISE]: 10
};

onDemoCertificateActionApproved((request) => {
  const data = request.requestData.requestData as TCertificateActionRequestData;
  const now = new Date().toISOString();
  const actor = {
    type: ActorType.USER,
    id: request.requesterId,
    name: request.requesterName,
    via: CertificateChangeVia.ApprovalRequest
  };
  if ("revocationReason" in data) {
    change(data.certificateId, {
      status: CertStatus.REVOKED,
      revokedAt: now,
      revocationReason: revocationReasonCodes[data.revocationReason],
      revokedByActorType: actor.type,
      revokedByActorId: actor.id,
      revokedByActorName: actor.name,
      revokedVia: actor.via
    });
    return;
  }
  change(data.certificateId, {
    deletedAt: now,
    deletedByActorType: actor.type,
    deletedByActorId: actor.id,
    deletedByActorName: actor.name,
    deletedVia: actor.via
  });
});

const systemView = (id: string, name: string, filters: TSystemView["filters"]): TSystemView => ({
  id,
  name,
  filters,
  columns: null,
  isSystem: true,
  createdByUserId: null
});

const systemViews = [
  systemView("system-default", "Default", {}),
  systemView("system-all", "All Certificates", { includeDeleted: true }),
  systemView("system-expiring-7d", "Expiring in 7 days", { status: ["active"], notAfterTo: "+7d" }),
  systemView("system-expiring-30d", "Expiring in 30 days", {
    status: ["active"],
    notAfterTo: "+30d"
  }),
  systemView("system-renewed", "Renewed", { status: ["renewed"] }),
  systemView("system-expired", "Expired", { status: ["expired"] }),
  systemView("system-revoked", "Revoked", { status: ["revoked"] }),
  systemView("system-deleted", "Deleted", { status: [CertStatus.DELETED] }),
  systemView("system-pqc", "Post-Quantum (PQC)", {}),
  systemView("system-non-pqc", "Classical (Non-PQC)", {})
];

const savedView = (
  id: string,
  name: string,
  filters: TCertificateInventoryView["filters"],
  createdByUserId: string,
  isShared: boolean
): TCertificateInventoryView => ({
  id,
  projectId,
  name,
  filters,
  columns: null,
  createdByUserId,
  isShared,
  createdAt: day(-60),
  updatedAt: day(-12)
});

const views = createFixtureStore<(TCertificateInventoryView & { applicationId?: string })[]>([
  savedView(
    "6e1f3a92-4c7b-4d08-8a5e-2b9c0d7f1e34",
    "Production TLS on RSA",
    { keyAlgorithm: [CertKeyAlgorithm.RSA_2048, CertKeyAlgorithm.RSA_4096], status: "active" },
    "u-marcus",
    true
  ),
  savedView(
    "a2c84e17-9b3d-4f60-b1e5-7d0a6c3f8e29",
    "mTLS client certificates",
    { profileIds: [mtlsClient.id] },
    "u-sarah",
    false
  )
]);

const viewChange = (viewId: string, patch: Partial<TCertificateInventoryView>) => {
  views.update((current) =>
    current.map((view) => (view.id === viewId ? { ...view, ...patch, updatedAt: day(0) } : view))
  );
  const found = views.get().find((view) => view.id === viewId);
  if (!found) throw new Error("View not found");
  return found;
};

const demoPem = (cert: TCertificate, label: string) => {
  const seed = `demo ${label.toLowerCase()} for ${cert.commonName} ${cert.serialNumber} `;
  return [
    `-----BEGIN ${label}-----`,
    ...(btoa(seed.repeat(Math.ceil(900 / seed.length))).match(/.{1,64}/g) ?? []),
    `-----END ${label}-----`
  ].join("\n");
};

const demoLongChains: Record<string, string[]> = {
  "4c9e2b71-0d8f-4a36-b5e1-9f7a3c6d2e80": [
    "Acme Payments Issuing CA G3",
    "Acme PCI Cardholder Data Environment Policy CA",
    "Acme Internal Root CA cross-signed by Acme Legacy Root 2016",
    "Acme Legacy Root 2016"
  ]
};

const demoCertificatePem = (serialNumber: string) => {
  const cert = store.get().find((entry) => entry.serialNumber === serialNumber);
  if (!cert) return undefined;
  const chainNames = demoLongChains[cert.id] ?? (cert.caId ? authorities.map((ca) => ca.name) : []);
  return {
    serialNumber,
    certificate: demoPem(cert, "CERTIFICATE"),
    certificateChain: chainNames
      .map((name) => demoPem({ ...cert, commonName: name }, "CERTIFICATE"))
      .join("\n"),
    privateKey: cert.hasPrivateKey === false ? null : demoPem(cert, "PRIVATE KEY")
  };
};

const useDemoCertificatePem = (serialNumber: string, withKey: boolean) => {
  store.use();
  const pem = serialNumber ? demoCertificatePem(serialNumber) : undefined;
  return {
    data: pem && (withKey ? pem : { ...pem, privateKey: undefined }),
    isPending: !pem,
    error: serialNumber && !pem ? new Error("Certificate not found") : null
  };
};

export const certificatesDemo: CertificatesAdapter = {
  useInstanceState: () =>
    result({
      activeProjectId: projectId,
      projects: [
        {
          id: projectId,
          name: projectId,
          slug: projectId,
          createdAt: day(-400)
        }
      ],
      isMultiInstance: false
    }),
  useCertificates: (dto) => {
    const needle = dto.search?.trim().toLowerCase();
    const statuses = asList(dto.status);
    const algorithms = asList(dto.keyAlgorithm);
    const sources = asList(dto.source);
    const direction = dto.sortOrder === "desc" ? -1 : 1;
    const sortKey = dto.sortBy === "notBefore" ? "notBefore" : "notAfter";
    const statusSet = new Set<string>(statuses);
    const algorithmSet = new Set<string>(algorithms);
    const excludedAlgorithmSet = new Set<string>(dto.excludeKeyAlgorithm);
    const sourceSet = new Set<string>(sources);
    const keySizeSet = new Set(dto.keySizes);
    const caIdSet = new Set(dto.caIds);
    const profileIdSet = new Set(dto.profileIds);
    const enrollmentTypeSet = new Set<string>(dto.enrollmentTypes);
    const matched = store
      .use()
      .filter((cert) => dto.includeDeleted || statusSet.has(CertStatus.DELETED) || !cert.deletedAt)
      .filter(
        (cert) =>
          !needle ||
          [cert.commonName, cert.serialNumber, cert.id, cert.altNames ?? ""].some((value) =>
            value.toLowerCase().includes(needle)
          )
      )
      .filter(
        (cert) =>
          !statusSet.size || statusSet.has(cert.deletedAt ? CertStatus.DELETED : cert.status)
      )
      .filter((cert) => !algorithmSet.size || algorithmSet.has(cert.keyAlgorithm ?? ""))
      .filter((cert) => !cert.keyAlgorithm || !excludedAlgorithmSet.has(cert.keyAlgorithm))
      .filter((cert) => !sourceSet.size || sourceSet.has(cert.source ?? CertSource.Issued))
      .filter((cert) => !keySizeSet.size || keySizeSet.has(keySize(cert.keyAlgorithm)))
      .filter((cert) => !caIdSet.size || caIdSet.has(cert.caId))
      .filter((cert) => !profileIdSet.size || profileIdSet.has(cert.profileId ?? ""))
      .filter((cert) => !enrollmentTypeSet.size || enrollmentTypeSet.has(cert.enrollmentType ?? ""))
      .filter((cert) => within(cert.notAfter, dto.notAfterFrom, dto.notAfterTo))
      .filter((cert) => within(cert.notBefore, dto.notBeforeFrom, dto.notBeforeTo))
      .sort((a, b) => a[sortKey].localeCompare(b[sortKey]) * direction);
    return result({
      certificates: matched.slice(dto.offset, dto.offset + dto.limit),
      totalCount: matched.length
    });
  },
  useDashboardStats: () => result(useDemoDashboardStats()),
  useStatusHistory: () => result(mockStatusHistory(useDemoDashboardStats().totals)),
  useActivityTrend: (_projectId, range) => {
    const scenario = useDashboardScenario();
    const { keys, scale: periodScale } = periodKeys(range);
    const scale = {
      fixtures: periodScale,
      empty: 0,
      optimal: periodScale * 40,
      stressed: periodScale * 1400
    }[scenario];
    return result({
      periods: keys.map((period, index) => ({
        period,
        issued: (1 + wave(index, 1, 4)) * scale,
        expired: wave(index, 4, 1) * scale,
        revoked: index % 9 === 4 ? scale : 0,
        renewed: wave(index, 2.5, 3) * scale
      }))
    });
  },
  usePqcTrend: (_projectId, range) => {
    const { keys, scale } = periodKeys(range);
    const pqcShare = store.use().filter((cert) => isPqcAlgorithm(cert.keyAlgorithm ?? "")).length;
    return result({
      periods: keys.map((period, index) => ({
        period,
        pqc: index > keys.length / 2 ? wave(index, 3, pqcShare + 1) * scale : 0,
        nonPqc: (1 + wave(index, 1, 3)) * scale
      }))
    });
  },
  useSigners: ({ offset = 0, limit = 25, search }) => {
    const matched = signers.filter((signer) => !search || signer.name.includes(search));
    return result({ signers: matched.slice(offset, offset + limit), totalCount: matched.length });
  },
  useSigningOperations: ({ signerId, offset = 0, limit = 25, status }) => {
    const matched = signingOperations.filter(
      (operation) => operation.signerId === signerId && (!status || operation.status === status)
    );
    return {
      data: signerId
        ? { operations: matched.slice(offset, offset + limit), totalCount: matched.length }
        : undefined,
      isPending: false,
      error: null
    };
  },
  useSigningActivityTrend: ({ range, signerIds }) => {
    const { periods, operations } = signingActivity(range, signerIds);
    return result(
      periods.map((period) => {
        const inPeriod = operations.filter((operation) => operation.period === period);
        const failed = inPeriod.filter(
          (operation) => operation.status === SigningOperationStatus.Failed
        ).length;
        return { period, success: inPeriod.length - failed, failed };
      })
    );
  },
  useSigningActivityBySigner: ({ range, signerIds, orderBy, orderDirection }) => {
    const { periods, operations } = signingActivity(range, signerIds);
    const signerTotals = signers
      .filter((signer) => !signerIds?.length || signerIds.includes(signer.id))
      .map((signer) => {
        const own = operations.filter((operation) => operation.signerId === signer.id);
        const failed = own.filter(
          (operation) => operation.status === SigningOperationStatus.Failed
        ).length;
        return {
          signerId: signer.id,
          signerName: signer.name,
          success: own.length - failed,
          failed
        };
      })
      .sort((a, b) => {
        const valueOf = (entry: typeof a) =>
          orderBy === SigningActivityOrderBy.Failed ? entry.failed : entry.success + entry.failed;
        const order = orderDirection === OrderByDirection.ASC ? 1 : -1;
        return (valueOf(a) - valueOf(b)) * order || a.signerName.localeCompare(b.signerName);
      });
    const charted =
      signerIds?.length || signerTotals.length <= MAX_SIGNING_ACTIVITY_SIGNERS
        ? signerTotals
        : signerTotals.slice(0, MAX_SIGNING_ACTIVITY_SIGNERS - 1);
    const chartedIds = charted.map((entry) => entry.signerId);
    return result({
      signerTotals,
      periods: periods.map((period) => {
        const inPeriod = operations.filter((operation) => operation.period === period);
        return {
          period,
          signerCounts: Object.fromEntries(
            chartedIds.map((id) => [
              id,
              inPeriod.filter((operation) => operation.signerId === id).length
            ])
          ),
          otherCount: inPeriod.filter((operation) => !chartedIds.includes(operation.signerId))
            .length
        };
      })
    });
  },
  useProjectPermission: () => result(projectPermission),
  useCertificate: (certificateId) => {
    const find = (certs: TCertificate[]) => {
      const found = certs.find((cert) => cert.id === certificateId);
      return found ? { certificate: found } : undefined;
    };
    return {
      ...result(find(store.use())),
      isFetching: false,
      refetch: async () => ({ data: find(store.get()), error: null })
    };
  },
  useCertificateAuthorities: () => {
    const all = [...authorities, ...codeSigningAuthorities, ...useDemoCreatedCas()];
    return { ...result(all), isFetching: false, refetch: async () => ({ data: all, error: null }) };
  },
  useCertificateProfiles: () => {
    const rows = demoCertificateProfiles.use();
    return result({ certificateProfiles: rows, totalCount: rows.length });
  },
  useInstallations: ({ certificateId }) => {
    const list = (certs: TCertificate[]) => {
      const cert = certs.find((entry) => entry.id === certificateId);
      const found =
        cert?.status === CertStatus.ACTIVE && cert.source !== CertSource.Imported
          ? installations
          : [];
      return { installations: found, totalCount: found.length };
    };
    return {
      ...result(list(store.use())),
      isFetching: false,
      refetch: async () => ({ data: list(store.get()), error: null })
    };
  },
  useDeleteCertificate: fixtureMutation(({ id }): TDeleteCertResponse => {
    const current = store.get().find((cert) => cert.id === id);
    if (!current) throw new Error("Certificate not found");
    const approvalRequestId = requestDemoDeletion(current);
    if (approvalRequestId)
      return {
        message: "Deletion request submitted for approval",
        status: CertificateDeletionStatus.PendingApproval,
        serialNumber: current.serialNumber,
        approvalRequestId
      };
    return {
      certificate: change(id, {
        deletedAt: new Date().toISOString(),
        deletedByActorType: demoChangeByMe.actorType,
        deletedByActorId: demoChangeByMe.actorId,
        deletedByActorName: demoChangeByMe.actorName,
        deletedVia: demoChangeByMe.via
      })
    };
  }),
  useRevokeCertificate: fixtureMutation(({ id, revocationReason }): TRevokeCertResponse => {
    const current = store.get().find((cert) => cert.id === id);
    if (!current) throw new Error("Certificate not found");
    const approvalRequestId = requestDemoRevocation(current, revocationReason);
    if (approvalRequestId)
      return {
        message: "Revocation request submitted for approval",
        status: CertificateRevocationStatus.PendingApproval,
        serialNumber: current.serialNumber,
        approvalRequestId
      };
    const revokedAt = new Date().toISOString();
    const cert = change(id, {
      status: CertStatus.REVOKED,
      revokedAt,
      revocationReason: revocationReasonCodes[revocationReason as CrlReason],
      revokedByActorType: demoChangeByMe.actorType,
      revokedByActorId: demoChangeByMe.actorId,
      revokedByActorName: demoChangeByMe.actorName,
      revokedVia: demoChangeByMe.via
    });
    return {
      message: "Successfully revoked certificate",
      status: CertificateRevocationStatus.Revoked,
      serialNumber: cert.serialNumber,
      revokedAt
    };
  }),
  useRenewalPreview: () =>
    result({
      hasOriginatingRequest: false,
      hasOriginatingCsr: true,
      request: { altNames: [], keyUsages: [], extendedKeyUsages: [], customExtensions: [] },
      issuerModifiedFields: []
    }),
  useRenewCertificate: fixtureMutation(({ certificateId, attributes }) => {
    const current = store.get().find((cert) => cert.id === certificateId);
    if (!current) throw new Error("Certificate not found");
    const renewed = add({
      ...current,
      id: crypto.randomUUID(),
      serialNumber: demoSerial(),
      notBefore: day(0),
      notAfter: day(ttlDays(attributes?.ttl)),
      renewedFromCertificateId: current.id,
      renewedByCertificateId: undefined,
      renewedAt: undefined,
      renewedByActorType: undefined,
      renewedByActorId: undefined,
      renewedByActorName: undefined,
      renewedVia: undefined
    });
    change(certificateId, {
      renewedByCertificateId: renewed.id,
      renewedAt: new Date().toISOString(),
      renewedByActorType: demoChangeByMe.actorType,
      renewedByActorId: demoChangeByMe.actorId,
      renewedByActorName: demoChangeByMe.actorName,
      renewedVia: demoChangeByMe.via
    });
    return {
      status: CertificateRequestStatus.ISSUED,
      ...issuedResponse(renewed),
      projectId,
      certificateRequestId: crypto.randomUUID()
    };
  }),
  useUpdateRenewalConfig: fixtureMutation(
    ({ certificateId, renewBeforeDays, enableAutoRenewal }) => {
      const next = enableAutoRenewal === false ? undefined : renewBeforeDays;
      change(certificateId, { renewBeforeDays: next });
      return { message: "Updated auto renewal", renewBeforeDays: next };
    }
  ),
  useImportCertificate: fixtureMutation(({ profileId, applicationId, privateKeyPem }) => {
    const imported = add(
      certificate(
        crypto.randomUUID(),
        "imported.example.com",
        ["imported.example.com"],
        demoSerial(),
        30,
        335,
        demoCertificateProfiles.get().find((entry) => entry.id === profileId) ?? tlsServer,
        CertKeyAlgorithm.RSA_2048,
        {
          source: CertSource.Imported,
          profileId: profileId ?? undefined,
          applicationId: applicationId ?? undefined,
          applicationName: applicationName(applicationId),
          hasPrivateKey: Boolean(privateKeyPem)
        }
      )
    );
    return {
      certificateId: imported.id,
      certificate: DEMO_PEM,
      serialNumber: imported.serialNumber
    };
  }),
  useImportPkcs12Entries: fixtureMutation(({ entries, applicationId, profileIdByFingerprint }) =>
    entries.map((entry) => {
      const profileId = profileIdByFingerprint?.[entry.fingerprintSha256];
      add(
        certificate(
          crypto.randomUUID(),
          entry.commonName ?? entry.alias ?? "imported.example.com",
          entry.altNames ? entry.altNames.split(",").map((name) => name.trim()) : [],
          entry.serialNumber,
          30,
          Math.max(1, Math.round((new Date(entry.notAfter).getTime() - Date.now()) / 864e5)),
          demoCertificateProfiles.get().find((item) => item.id === profileId) ?? tlsServer,
          CertKeyAlgorithm.RSA_2048,
          {
            source: CertSource.Imported,
            profileId,
            applicationId,
            applicationName: applicationName(applicationId),
            hasPrivateKey: Boolean(entry.privateKeyPem)
          }
        )
      );
      return { entry };
    })
  ),
  useIssueCertificate: fixtureMutation(({ profileId, applicationId, attributes, csr }) => {
    const commonName = attributes?.commonName || (csr ? "csr.example.com" : "new.example.com");
    const issued = add(
      certificate(
        crypto.randomUUID(),
        commonName,
        attributes?.altNames?.map((name) => name.value) ?? [],
        demoSerial(),
        0,
        ttlDays(attributes?.ttl),
        demoCertificateProfiles.get().find((entry) => entry.id === profileId) ?? tlsServer,
        (attributes?.keyAlgorithm as CertKeyAlgorithm) || CertKeyAlgorithm.RSA_2048,
        { applicationId, applicationName: applicationName(applicationId) }
      )
    );
    const certificateRequestId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    demoCertificateRequests.update((current) => [
      {
        id: certificateRequestId,
        applicationId: applicationId ?? null,
        status: CertificateRequestStatus.ISSUED,
        commonName,
        altNames: issued.altNames ?? commonName,
        profileId: issued.profileId ?? null,
        profileName: issued.profileName ?? null,
        caId: issued.caId ?? null,
        certificateId: issued.id,
        approvalRequestId: null,
        errorMessage: null,
        pendingMessage: null,
        createdAt,
        updatedAt: createdAt,
        certificate: { id: issued.id, serialNumber: issued.serialNumber, status: issued.status }
      },
      ...current
    ]);
    return { certificate: issuedResponse(issued), certificateRequestId };
  }),
  useCertificateBody: (serialNumber) => useDemoCertificatePem(serialNumber, false),
  useCertificateBundle: (serialNumber) => useDemoCertificatePem(serialNumber, true),
  useExportCertificate: fixtureMutation(({ certificateId, fileName, format, pkcs12 }) => {
    const cert = store.get().find((entry) => entry.id === certificateId);
    if (!cert) throw new Error("Certificate not found");
    if (format === "pkcs12") {
      if (!pkcs12) throw new Error("A keystore password and alias are required");
      FileSaver.saveAs(
        new Blob([new TextEncoder().encode(demoPem(cert, "PKCS12"))], {
          type: "application/octet-stream"
        }),
        `${fileName}.p12`
      );
      return;
    }
    if (format === "key") {
      FileSaver.saveAs(
        new Blob([`${demoPem(cert, "PRIVATE KEY")}\n`], { type: "application/x-pem-file" }),
        `${fileName}-key.pem`
      );
      return;
    }
    const chain = authorities.map((ca) => demoPem({ ...cert, commonName: ca.name }, "CERTIFICATE"));
    const body = [demoPem(cert, "CERTIFICATE"), ...(format === "chain" ? chain : [])].join("\n");
    FileSaver.saveAs(
      new Blob([`${body}\n`], { type: "application/x-pem-file" }),
      `${fileName}${format === "chain" ? "-chain" : ""}.pem`
    );
  }),
  useUpdateCertificateMetadata: fixtureMutation(({ certificateId, metadata }) => ({
    metadata: change(certificateId, { metadata }).metadata ?? []
  })),
  useAssignToApplication: fixtureMutation(({ certificateId, applicationId }) =>
    change(certificateId, { applicationId, applicationName: applicationName(applicationId) })
  ),
  useInventoryViews: (applicationId) => {
    const saved = views.use().filter((view) => view.applicationId === applicationId);
    const data: TListInventoryViewsResponse = {
      systemViews,
      sharedViews: saved
        .filter((view) => view.isShared)
        .map((view) => ({ ...view, isSystem: false as const, isShared: true as const })),
      customViews: saved
        .filter((view) => !view.isShared && view.createdByUserId === "u-sarah")
        .map((view) => ({ ...view, isSystem: false as const, isShared: false as const }))
    };
    return result(data);
  },
  useCreateInventoryView: fixtureMutation(({ name, filters, isShared, applicationId }) => {
    const created = savedView(crypto.randomUUID(), name, filters, "u-sarah", Boolean(isShared));
    views.update((current) => [...current, { ...created, applicationId }]);
    return created;
  }),
  useUpdateInventoryView: fixtureMutation(({ viewId, ...patch }) => viewChange(viewId, patch)),
  useDeleteInventoryView: fixtureMutation(({ viewId }) => {
    const removed = viewChange(viewId, {});
    views.update((current) => current.filter((view) => view.id !== viewId));
    return removed;
  }),
  useDigiCertOrders: () => result([])
};

export const certificatesDemoCounts = () => ({
  certificatesCount: store.get().filter((entry) => !entry.deletedAt).length,
  certificateAuthoritiesCount: authorities.length,
  signersCount: signers.length
});
