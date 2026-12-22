import {
  AlertChannelType,
  AlertEventType,
  AlertPrincipalType,
  AlertResourceType,
  AlertRunStatus,
  CaAlertEventType,
  CertificateAlertResourceType,
  CertificateApplicationAlertEventType,
  CertificateManagerAlertEventType,
  CertificateSyncAlertEventType,
  normalizeWebhookUrl,
  SignerAlertEventType,
  type TAlert,
  type TAlertChannelEmbedded,
  type TAlertChannelInput,
  type TAlertFilterValue,
  type TCreateAlertDTO
} from "@app/hooks/api/alerts/types";
import { CertSource } from "@app/hooks/api/certificates/enums";
import type { TPkiApplicationListItem } from "@app/hooks/api/pkiApplications/types";
import type { OrgUser } from "@app/hooks/api/users/types";

import { V4_DEMO_ORG_ID } from "../../mode";
import { createFixtureStore, fixtureMutation } from "../fixture-store";
import { demoApplications } from "../pki-applications/demo-store";
import { demoPkiSyncs } from "../pki-syncs/demo";
import type { CertManagerAlertsAdapter } from "./contract-alerts";

const PROJECT_ID = "internal-pki";
const PAYMENTS_APPLICATION_ID =
  demoApplications.get().find((entry) => entry.name === "payments-api")?.id ?? "payments-api";
const hoursAgo = (count: number) => new Date(Date.now() - count * 3_600_000).toISOString();

const application = (id: string, name: string, certificateCount: number) => ({
  id,
  projectId: PROJECT_ID,
  name,
  description: null,
  createdAt: "2026-04-02T10:00:00Z",
  updatedAt: "2026-04-02T10:00:00Z",
  profileCount: 2,
  memberCount: 4,
  certificateCount,
  isMember: true
});

const applications: TPkiApplicationListItem[] = [
  application("7d3e1a90-5b2c-4e8f-a1d6-3c9b0e7f2a41", "Payments API", 18),
  application("9a4f2b61-0c7d-4a3e-b8f5-6e1d2c9a7b52", "Edge gateway", 42),
  application("1c8e5d72-3f9a-4b6c-8d0e-7a2b5f1c9e63", "Internal tools", 7)
];

const orgUser = (
  id: string,
  firstName: string,
  lastName: string,
  email: string,
  status: OrgUser["status"] = "accepted",
  isActive = true
): OrgUser => ({
  id: `membership-${id}`,
  metadata: [],
  user: {
    id,
    username: email,
    email,
    isEmailVerified: true,
    firstName,
    lastName,
    publicKey: "",
    superAdmin: false
  },
  inviteEmail: email,
  organization: V4_DEMO_ORG_ID,
  role: "member",
  status,
  deniedPermissions: [],
  roleId: "member",
  isActive
});

const orgUsers: OrgUser[] = [
  orgUser("u-sarah", "Sarah", "Lin", "sarah@acme.dev"),
  orgUser("u-marcus", "Marcus", "Webb", "marcus@acme.dev"),
  orgUser("u-priya", "Priya", "Raman", "priya@acme.dev"),
  orgUser("u-diego", "Diego", "Alvarez", "diego@acme.dev"),
  orgUser("u-hana", "Hana", "Kim", "hana@acme.dev"),
  orgUser("u-tom", "Tom", "Becker", "tom@acme.dev", "invited"),
  orgUser("u-lena", "Lena", "Novak", "lena@acme.dev", "accepted", false)
];

const filterNames: Record<string, string> = {
  ...Object.fromEntries(applications.map(({ id, name }) => [id, name])),
  "4a6c2e81-0b3d-4f57-8e19-7d2a5c0f3b64": "tls-server",
  "b9e03d57-6f21-4c8a-91d4-2e7b8a6c0f15": "mtls-client",
  "e2c75a19-8d40-4b6e-a3f2-5c1d9e0b7a28": "code-signing",
  "5b1f7c3a-8e2d-4a69-b0c4-9d6e3f2a1b85": "release-signer",
  "c3a8e041-6d7b-4f12-9e5c-2b4f8a0d6e93": "firmware-signer",
  "8d2f4c61-3a7e-4b19-9f05-c6e1a2b7d438": "acme-issuing-g2"
};

const toFilters = (condition: TAlert["condition"]) => {
  const syncNameById = new Map(demoPkiSyncs.get().map(({ id, name }) => [id, name]));
  return Object.fromEntries(
    (["applicationIds", "profileIds", "signerIds", "caIds", "sources", "syncIds"] as const).flatMap(
      (kind) => {
        const ids: string[] = condition?.[kind] ?? [];
        return ids.length
          ? [
              [
                kind,
                ids.map((id): TAlertFilterValue => ({
                  id,
                  name:
                    kind === "syncIds" ? (syncNameById.get(id) ?? null) : (filterNames[id] ?? null)
                }))
              ]
            ]
          : [];
      }
    )
  );
};

const savedFlag = (value: unknown, previous: unknown) =>
  value === null ? false : Boolean(value) || Boolean(previous);

const isUrlChanged = (savedUrl: unknown, url: unknown) =>
  typeof savedUrl === "string" &&
  savedUrl !== "" &&
  normalizeWebhookUrl(savedUrl) !== normalizeWebhookUrl(typeof url === "string" ? url : undefined);

export const toStoredChannel = (
  input: TAlertChannelInput,
  previous?: TAlertChannelEmbedded
): TAlertChannelEmbedded => {
  const config = input.config ?? {};
  const before = previous?.config ?? {};
  const stored: Record<AlertChannelType, () => Record<string, unknown>> = {
    [AlertChannelType.Email]: () =>
      config.sendOneEmailToAllRecipients === true ? { sendOneEmailToAllRecipients: true } : {},
    [AlertChannelType.SlackApp]: () => ({
      workflowIntegrationId: config.workflowIntegrationId,
      channels: config.channels ?? []
    }),
    [AlertChannelType.Slack]: () => ({
      hasWebhookUrl: savedFlag(config.webhookUrl, before.hasWebhookUrl)
    }),
    [AlertChannelType.MicrosoftTeams]: () => ({
      hasWebhookUrl: savedFlag(config.webhookUrl, before.hasWebhookUrl)
    }),
    [AlertChannelType.Webhook]: () => {
      const urlChanged = isUrlChanged(before.url, config.url);
      const keep = (field: string, flag: string) =>
        config.authType === before.authType && !urlChanged
          ? savedFlag(config[field], before[flag])
          : Boolean(config[field]);
      return {
        url: config.url,
        hasSigningSecret: savedFlag(config.signingSecret, before.hasSigningSecret),
        ...(config.authType
          ? {
              authType: config.authType,
              basicUsername: config.basicUsername,
              authHeaderName: config.authHeaderName,
              hasAuthCredentials: keep("authCredentials", "hasAuthCredentials"),
              hasBasicPassword: keep("basicPassword", "hasBasicPassword"),
              hasAuthHeaderValue: keep("authHeaderValue", "hasAuthHeaderValue")
            }
          : {}),
        headers: config.headers ?? []
      };
    },
    [AlertChannelType.PagerDuty]: () => ({
      hasIntegrationKey: savedFlag(config.integrationKey, before.hasIntegrationKey)
    }),
    [AlertChannelType.IncidentIo]: () => {
      const urlChanged = isUrlChanged(before.url, config.url);
      return {
        url: config.url,
        hasToken: urlChanged ? Boolean(config.token) : savedFlag(config.token, before.hasToken)
      };
    }
  };
  return {
    id: input.id ?? crypto.randomUUID(),
    name: input.name,
    channelType: input.channelType,
    enabled: input.enabled ?? true,
    config: stored[input.channelType](),
    recipients: input.recipients ?? []
  };
};

const alert = (
  fields: Pick<TAlert, "id" | "name" | "eventType" | "resourceType" | "condition" | "channels"> &
    Partial<TAlert>
): TAlert => ({
  description: null,
  resourceId: null,
  enabled: true,
  orgId: V4_DEMO_ORG_ID,
  projectId: PROJECT_ID,
  resourceName: null,
  filters: toFilters(fields.condition),
  lastRun: null,
  createdAt: "2026-09-14T16:20:00Z",
  updatedAt: "2026-10-28T09:05:00Z",
  ...fields
});

const IDENTITY_PROJECT_ID = "payments-api";
const MESH_WORKLOAD = "2c7e9a14-6d3b-4f8a-91c5-b0e7d3a6f412";
const SETTLEMENT_BROKER = "f04b7d19-3e6a-4c82-b1d5-9a7e2c6f8d30";

const VERCEL_PREVIEW_SYNC = "c83b5d07-2e91-4f6a-9c4d-8b0f1e7a5d22";

const syncFailureAlert = (syncName: string, id: string, channels: TAlert["channels"]) =>
  alert({
    id,
    name: "Sync failure alert",
    eventType: AlertEventType.SecretSyncFailed,
    resourceType: AlertResourceType.SecretSync,
    resourceId: `sync-${syncName}`,
    projectId: IDENTITY_PROJECT_ID,
    condition: null,
    channels
  });

const syncAlerts = () => [
  syncFailureAlert("aws-parameter-store-payments-dev", "5b8c2d41-7e3f-4a19-b6d0-2c9e8f1a3b51", [
    {
      id: "c1a2b3c4-0201-4000-8000-000000000001",
      name: "Email",
      channelType: AlertChannelType.Email,
      enabled: true,
      config: {},
      recipients: [
        { principalType: AlertPrincipalType.ProjectAdmins, principalId: IDENTITY_PROJECT_ID }
      ]
    }
  ]),
  syncFailureAlert("aws-secrets-manager-payments-prod", "6c9d3e52-8f40-4b2a-a7e1-3d0f9a2b4c62", [
    {
      id: "c1a2b3c4-0202-4000-8000-000000000001",
      name: "Email",
      channelType: AlertChannelType.Email,
      enabled: true,
      config: {},
      recipients: [
        { principalType: AlertPrincipalType.ProjectAdmins, principalId: IDENTITY_PROJECT_ID },
        { principalType: AlertPrincipalType.User, principalId: "u-sarah" },
        { principalType: AlertPrincipalType.Email, principalId: "payments-oncall@acme.com" }
      ]
    },
    {
      id: "c1a2b3c4-0202-4000-8000-000000000002",
      name: "Slack payments production on-call escalations",
      channelType: AlertChannelType.Slack,
      enabled: true,
      config: { hasWebhookUrl: true },
      recipients: []
    },
    {
      id: "c1a2b3c4-0202-4000-8000-000000000003",
      name: "PagerDuty",
      channelType: AlertChannelType.PagerDuty,
      enabled: true,
      config: { hasIntegrationKey: true },
      recipients: []
    },
    {
      id: "c1a2b3c4-0202-4000-8000-000000000004",
      name: "Email 2",
      channelType: AlertChannelType.Email,
      enabled: false,
      config: {},
      recipients: []
    }
  ])
];

const rotationAlerts = () => [
  alert({
    id: "7da4f063-9051-4c3b-b8f2-4e1a0b3c5d73",
    name: "Rotation failure alert",
    eventType: AlertEventType.SecretRotationFailed,
    resourceType: AlertResourceType.SecretRotation,
    resourceId: "rotation-ledger-app-db-creds",
    projectId: IDENTITY_PROJECT_ID,
    condition: null,
    channels: [
      {
        id: "c1a2b3c4-0301-4000-8000-000000000001",
        name: "Email",
        channelType: AlertChannelType.Email,
        enabled: true,
        config: {},
        recipients: [
          { principalType: AlertPrincipalType.ProjectAdmins, principalId: IDENTITY_PROJECT_ID },
          { principalType: AlertPrincipalType.Email, principalId: "ledger-dba@acme.com" }
        ]
      }
    ]
  })
];

const identityAlerts = () => [
  alert({
    id: "4a2b7e5c-bf64-4c8d-99a5-3b0e6f2c4d44",
    name: "Vercel preview sync credentials expiring",
    eventType: AlertEventType.IdentityAuthenticationExpiry,
    resourceType: AlertResourceType.IdentityAuthentication,
    resourceId: VERCEL_PREVIEW_SYNC,
    projectId: null,
    condition: { alertBefore: "7d", dailyReminder: true },
    channels: [
      {
        id: "c1a2b3c4-0104-4000-8000-000000000001",
        name: "Email",
        channelType: AlertChannelType.Email,
        enabled: true,
        config: {},
        recipients: [{ principalType: AlertPrincipalType.User, principalId: "u-sarah" }]
      }
    ]
  }),
  alert({
    id: "1d9e4b27-8c31-4f5a-a6d2-0e7b3c9f1a11",
    name: "Client secret expiring",
    eventType: AlertEventType.IdentityAuthenticationExpiry,
    resourceType: AlertResourceType.IdentityAuthentication,
    resourceId: MESH_WORKLOAD,
    projectId: IDENTITY_PROJECT_ID,
    condition: { alertBefore: "14d", dailyReminder: true },
    channels: [
      {
        id: "c1a2b3c4-0101-4000-8000-000000000001",
        name: "Email",
        channelType: AlertChannelType.Email,
        enabled: true,
        config: {},
        recipients: [{ principalType: AlertPrincipalType.User, principalId: "u-sarah" }]
      }
    ]
  }),
  alert({
    id: "2e0f5c38-9d42-4a6b-b7e3-1f8c4d0a2b22",
    name: "Settlement broker credentials expiring across every cross-account reconciliation region",
    eventType: AlertEventType.IdentityAuthenticationExpiry,
    resourceType: AlertResourceType.IdentityAuthentication,
    resourceId: SETTLEMENT_BROKER,
    projectId: IDENTITY_PROJECT_ID,
    condition: { alertBefore: "30d", dailyReminder: false },
    channels: [
      {
        id: "c1a2b3c4-0102-4000-8000-000000000001",
        name: "Email",
        channelType: AlertChannelType.Email,
        enabled: true,
        config: {},
        recipients: [
          { principalType: AlertPrincipalType.Email, principalId: "payments-oncall@acme.dev" }
        ]
      },
      {
        id: "c1a2b3c4-0102-4000-8000-000000000002",
        name: "Slack",
        channelType: AlertChannelType.SlackApp,
        enabled: true,
        config: {
          workflowIntegrationId: "wf-slack-acme",
          channels: [
            { id: "C06PAYMENTS", name: "payments-oncall" },
            { id: "C04SEC0PS", name: "security-ops" }
          ]
        },
        recipients: []
      },
      {
        id: "c1a2b3c4-0102-4000-8000-000000000003",
        name: "PagerDuty",
        channelType: AlertChannelType.PagerDuty,
        enabled: true,
        config: { hasIntegrationKey: true },
        recipients: []
      }
    ]
  }),
  alert({
    id: "3f1a6d49-ae53-4b7c-88f4-2a9d5e1b3c33",
    name: "Auth method changed on the settlement broker",
    eventType: AlertEventType.IdentityAuthMethodChanged,
    resourceType: AlertResourceType.IdentityAuthentication,
    resourceId: SETTLEMENT_BROKER,
    projectId: IDENTITY_PROJECT_ID,
    enabled: false,
    condition: null,
    channels: [
      {
        id: "c1a2b3c4-0103-4000-8000-000000000001",
        name: "Webhook",
        channelType: AlertChannelType.Webhook,
        enabled: true,
        config: { hasSigningSecret: true },
        recipients: []
      }
    ]
  })
];

const ORG_SCOPED_RESOURCE_TYPES: string[] = [
  AlertResourceType.IdentityAuthentication,
  AlertResourceType.AuditLogStream,
  AlertResourceType.Gateway
];

const orgAlerts = () => [
  alert({
    id: "8f3c1e2a-4b6d-4e9f-a7c0-5d2b8e1f9a61",
    name: "Stream delivery failure alert",
    eventType: AlertEventType.AuditLogStreamDeliveryFailed,
    resourceType: AlertResourceType.AuditLogStream,
    projectId: null,
    condition: null,
    channels: [
      {
        id: "c1a2b3c4-0301-4000-8000-000000000001",
        name: "Email",
        channelType: AlertChannelType.Email,
        enabled: true,
        config: {},
        recipients: [{ principalType: AlertPrincipalType.User, principalId: "u-sarah" }]
      }
    ]
  }),
  alert({
    id: "9a4d2f3b-5c7e-4fa0-b8d1-6e3c9f2a0b72",
    name: "Gateway offline alert",
    eventType: AlertEventType.GatewayOffline,
    resourceType: AlertResourceType.Gateway,
    projectId: null,
    condition: null,
    channels: [
      {
        id: "c1a2b3c4-0302-4000-8000-000000000001",
        name: "Email",
        channelType: AlertChannelType.Email,
        enabled: true,
        config: {},
        recipients: [{ principalType: AlertPrincipalType.User, principalId: "u-sarah" }]
      }
    ]
  })
];

const alerts = createFixtureStore<TAlert[]>([
  alert({
    id: "a1f3c5e7-2b4d-4f6a-8c0e-1d3f5a7c9e01",
    name: "TLS expiry, 30 days",
    description: "Warns the platform team before public TLS certificates lapse.",
    eventType: CertificateManagerAlertEventType.Expiry,
    resourceType: CertificateAlertResourceType.CertificateManager,
    condition: {
      alertBefore: "30d",
      dailyReminder: true,
      profileIds: ["4a6c2e81-0b3d-4f57-8e19-7d2a5c0f3b64"],
      sources: [CertSource.Issued, CertSource.Imported]
    },
    channels: [
      {
        id: "c1a2b3c4-0001-4000-8000-000000000001",
        name: "Email",
        channelType: AlertChannelType.Email,
        enabled: true,
        config: {},
        recipients: [
          { principalType: AlertPrincipalType.User, principalId: "u-sarah" },
          { principalType: AlertPrincipalType.User, principalId: "u-marcus" }
        ]
      },
      {
        id: "c1a2b3c4-0001-4000-8000-000000000002",
        name: "Slack",
        channelType: AlertChannelType.Slack,
        enabled: true,
        config: { hasWebhookUrl: true },
        recipients: []
      }
    ],
    lastRun: { timestamp: hoursAgo(2), status: AlertRunStatus.Success }
  }),
  alert({
    id: "b2e4d6f8-3c5e-4a7b-9d1f-2e4a6c8e0f12",
    name: "Payments issuance audit",
    eventType: CertificateManagerAlertEventType.Issuance,
    resourceType: CertificateAlertResourceType.CertificateManager,
    condition: { applicationIds: ["7d3e1a90-5b2c-4e8f-a1d6-3c9b0e7f2a41"] },
    channels: [
      {
        id: "c1a2b3c4-0002-4000-8000-000000000001",
        name: "Webhook",
        channelType: AlertChannelType.Webhook,
        enabled: true,
        config: {
          url: "https://hooks.acme.dev/pki/issuance",
          hasSigningSecret: true,
          authType: "bearer",
          hasAuthCredentials: true,
          headers: [{ key: "X-Env", value: "production" }]
        },
        recipients: []
      }
    ],
    lastRun: { timestamp: hoursAgo(26), status: AlertRunStatus.Partial }
  }),
  alert({
    id: "c3f5e7a9-4d6f-4b8c-ae20-3f5b7d9f1a23",
    name: "Release signer expiry",
    eventType: SignerAlertEventType.CertificateExpiry,
    resourceType: CertificateAlertResourceType.Signer,
    condition: {
      alertBefore: "2w",
      dailyReminder: false,
      signerIds: ["5b1f7c3a-8e2d-4a69-b0c4-9d6e3f2a1b85"]
    },
    channels: [
      {
        id: "c1a2b3c4-0003-4000-8000-000000000001",
        name: "PagerDuty",
        channelType: AlertChannelType.PagerDuty,
        enabled: true,
        config: { hasIntegrationKey: true },
        recipients: []
      }
    ],
    lastRun: { timestamp: hoursAgo(5), status: AlertRunStatus.Failed }
  }),
  alert({
    id: "a7d9c1e3-8b0d-4f2a-9e64-7d9f1b3d5e67",
    name: "Issuing CA expiry",
    description: "Gives the PKI team time to renew the issuing CA before its certificate lapses.",
    eventType: CaAlertEventType.CertificateExpiry,
    resourceType: CertificateAlertResourceType.CertificateAuthority,
    condition: {
      alertBefore: "3m",
      dailyReminder: true,
      caIds: ["8d2f4c61-3a7e-4b19-9f05-c6e1a2b7d438"]
    },
    channels: [
      {
        id: "c1a2b3c4-0007-4000-8000-000000000001",
        name: "Email",
        channelType: AlertChannelType.Email,
        enabled: true,
        config: {},
        recipients: [{ principalType: AlertPrincipalType.User, principalId: "u-priya" }]
      }
    ],
    lastRun: { timestamp: hoursAgo(3), status: AlertRunStatus.Success }
  }),
  alert({
    id: "b8e0d2f4-9c1e-4a3b-8f75-8e0a2c4e6f78",
    name: "Production sync failures",
    description: "Notifies the platform team when a certificate sync fails.",
    eventType: CertificateSyncAlertEventType.Failed,
    resourceType: CertificateAlertResourceType.CertificateSync,
    condition: null,
    channels: [
      {
        id: "c1a2b3c4-0008-4000-8000-000000000001",
        name: "Email",
        channelType: AlertChannelType.Email,
        enabled: true,
        config: {},
        recipients: [{ principalType: AlertPrincipalType.User, principalId: "u-priya" }]
      }
    ],
    lastRun: { timestamp: hoursAgo(2), status: AlertRunStatus.Success }
  }),
  alert({
    id: "d4a6f8b0-5e7a-4c9d-bf31-4a6c8e0a2b34",
    name: "Revocation notice",
    eventType: CertificateManagerAlertEventType.Revocation,
    resourceType: CertificateAlertResourceType.CertificateManager,
    enabled: false,
    condition: null,
    channels: [
      {
        id: "c1a2b3c4-0004-4000-8000-000000000001",
        name: "Email",
        channelType: AlertChannelType.Email,
        enabled: true,
        config: {},
        recipients: [
          { principalType: AlertPrincipalType.Email, principalId: "security@acme.dev" },
          { principalType: AlertPrincipalType.Group, principalId: "g-security" }
        ]
      }
    ]
  }),
  alert({
    id: "e5b7a9c1-6f8b-4dae-8c42-5b7d9f1b3c45",
    name: "Payments certificates expiring",
    eventType: CertificateApplicationAlertEventType.Expiry,
    resourceType: CertificateAlertResourceType.Application,
    resourceId: PAYMENTS_APPLICATION_ID,
    condition: { alertBefore: "30d", dailyReminder: true },
    channels: [
      {
        id: "c1a2b3c4-0005-4000-8000-000000000001",
        name: "Email",
        channelType: AlertChannelType.Email,
        enabled: true,
        config: {},
        recipients: [{ principalType: AlertPrincipalType.User, principalId: "u-sarah" }]
      }
    ],
    lastRun: { timestamp: hoursAgo(5), status: AlertRunStatus.Success }
  }),
  alert({
    id: "f6c8b0d2-7a9c-4ebf-9d53-6c8e0a2c4d56",
    name: "Issuance failures",
    eventType: CertificateApplicationAlertEventType.Issuance,
    resourceType: CertificateAlertResourceType.Application,
    resourceId: PAYMENTS_APPLICATION_ID,
    enabled: false,
    condition: null,
    channels: [
      {
        id: "c1a2b3c4-0006-4000-8000-000000000001",
        name: "Slack",
        channelType: AlertChannelType.Slack,
        enabled: true,
        config: { hasWebhookUrl: true },
        recipients: []
      }
    ]
  }),
  ...identityAlerts(),
  ...syncAlerts(),
  ...rotationAlerts(),
  ...orgAlerts()
]);

const byId = (alertId: string) => alerts.get().find((entry) => entry.id === alertId) as TAlert;

export const addDemoAlert = (dto: TCreateAlertDTO) => {
  const now = new Date().toISOString();
  const condition = (dto.condition ?? null) as TAlert["condition"];
  const created = alert({
    id: crypto.randomUUID(),
    name: dto.name,
    description: dto.description ?? null,
    eventType: dto.eventType,
    resourceType: dto.resourceType,
    resourceId: dto.resourceId ?? null,
    enabled: dto.enabled ?? true,
    projectId:
      dto.projectId ?? (ORG_SCOPED_RESOURCE_TYPES.includes(dto.resourceType) ? null : PROJECT_ID),
    condition,
    channels: dto.channels.map((channel) => toStoredChannel(channel)),
    createdAt: now,
    updatedAt: now
  });
  alerts.update((entries) => [...entries, created]);
  return created;
};

export const alertsDemo: CertManagerAlertsAdapter = {
  useAlerts: ({ resourceType, projectId, resourceId }) => ({
    data: alerts
      .use()
      .filter(
        (entry) =>
          entry.resourceType === resourceType &&
          (entry.projectId ?? undefined) === projectId &&
          (!resourceId || entry.resourceId === resourceId)
      ),
    isPending: false,
    isFetchedAfterMount: true,
    error: null
  }),
  useCreateAlert: fixtureMutation(addDemoAlert),
  useUpdateAlert: fixtureMutation(({ alertId, channels, condition, ...patch }) => {
    alerts.update((entries) =>
      entries.map((entry) => {
        if (entry.id !== alertId) return entry;
        const nextCondition =
          condition === undefined ? entry.condition : (condition as TAlert["condition"]);
        return {
          ...entry,
          ...patch,
          description: patch.description === undefined ? entry.description : patch.description,
          condition: nextCondition,
          filters: toFilters(nextCondition),
          channels: channels
            ? channels.map((channel) =>
                toStoredChannel(
                  channel,
                  entry.channels.find((saved) => saved.id === channel.id)
                )
              )
            : entry.channels,
          updatedAt: new Date().toISOString()
        };
      })
    );
    return byId(alertId);
  }),
  useDeleteAlert: fixtureMutation(({ alertId }) => {
    alerts.update((entries) => entries.filter((entry) => entry.id !== alertId));
    return { id: alertId };
  }),
  useTestAlertChannel: fixtureMutation(({ channelType, config, recipients }) => {
    if (channelType === AlertChannelType.Webhook && String(config?.url ?? "").includes("invalid")) {
      return { success: false, error: "The endpoint refused the connection." };
    }
    return {
      success: true,
      deliveredTo: channelType === AlertChannelType.Email ? (recipients?.length ?? 0) : 1
    };
  }),
  useAlertApplications: ({ search, limit = 100 }) => {
    const needle = search?.trim().toLowerCase();
    const matched = applications.filter(
      (entry) => !needle || entry.name.toLowerCase().includes(needle)
    );
    return {
      data: { applications: matched.slice(0, limit), total: matched.length },
      isPending: false,
      error: null
    };
  },
  useAlertOrgUsers: () => ({ data: orgUsers, isPending: false, error: null }),
  useHasEnterpriseAlerting: () => ({ data: true, isPending: false, error: null })
};
