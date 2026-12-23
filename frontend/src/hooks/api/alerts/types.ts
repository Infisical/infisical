import { z } from "zod";

import { UpgradeIntent } from "@app/components/license/UpgradeGate";
import { CertSource } from "@app/hooks/api/certificates/enums";
import { PolicyType } from "@app/hooks/api/policies/enums";
import { SecretScanningScanTrigger } from "@app/hooks/api/secretScanningV2/enums";

export enum AlertResourceType {
  IdentityAuthentication = "identity.authentication",
  PamFolder = "pam.folder",
  SecretReminder = "secret.reminder",
  AuditLogStream = "audit-log.stream",
  SecretRotation = "secret.rotation",
  SecretSync = "secret.sync",
  HoneyToken = "secret.honey-token",
  SecretAccessPolicy = "secret.access-policy",
  SecretChangePolicy = "secret.change-policy",
  SecretScanning = "secret-scanning.data-source",
  Gateway = "networking.gateway"
}

export enum AlertEventType {
  IdentityAuthenticationExpiry = "identity.authentication.expiry",
  IdentityAuthMethodChanged = "identity.authentication.auth-method-changed",
  PamAccessRequested = "pam.folder.access-requested",
  PamAccessRequestApproved = "pam.folder.access-request-approved",
  PamAccessRequestDenied = "pam.folder.access-request-denied",
  PamAccessRequestBypassed = "pam.folder.access-request-bypassed",
  AuditLogStreamDeliveryFailed = "audit-log.stream.delivery-failed",
  SecretRotationFailed = "secret.rotation.failed",
  SecretSyncFailed = "secret.sync.failed",
  HoneyTokenTriggered = "secret.honey-token.triggered",
  SecretAccessRequested = "secret.access-policy.access-requested",
  SecretAccessRequestApproved = "secret.access-policy.access-request-approved",
  SecretAccessRequestDenied = "secret.access-policy.access-request-denied",
  SecretAccessRequestBypassed = "secret.access-policy.access-request-bypassed",
  SecretChangeRequested = "secret.change-policy.change-requested",
  SecretChangeRequestApproved = "secret.change-policy.change-request-approved",
  SecretChangeRequestRejected = "secret.change-policy.change-request-rejected",
  SecretChangeRequestBypassed = "secret.change-policy.change-request-bypassed",
  SecretScanningSecretsDetected = "secret-scanning.data-source.secrets-detected",
  SecretScanningScanFailed = "secret-scanning.data-source.scan-failed",
  GatewayOffline = "networking.gateway.offline"
}

export const ALERT_RESOURCE_EVENT_TYPES: Record<AlertResourceType, AlertEventType[]> = {
  [AlertResourceType.IdentityAuthentication]: [
    AlertEventType.IdentityAuthenticationExpiry,
    AlertEventType.IdentityAuthMethodChanged
  ],
  [AlertResourceType.PamFolder]: [
    AlertEventType.PamAccessRequested,
    AlertEventType.PamAccessRequestApproved,
    AlertEventType.PamAccessRequestDenied,
    AlertEventType.PamAccessRequestBypassed
  ],
  // Reminder alerts are edited from the secret's reminder form, not the generic alert form.
  [AlertResourceType.SecretReminder]: [],
  [AlertResourceType.AuditLogStream]: [AlertEventType.AuditLogStreamDeliveryFailed],
  // Rotation alerts are edited from the rotation form, not the generic alert form.
  [AlertResourceType.SecretRotation]: [],
  // Sync alerts are edited from the sync form, not the generic alert form.
  [AlertResourceType.SecretSync]: [],
  // Honey token alerts are edited from the honey token form, not the generic alert form.
  [AlertResourceType.HoneyToken]: [],
  [AlertResourceType.SecretAccessPolicy]: [
    AlertEventType.SecretAccessRequested,
    AlertEventType.SecretAccessRequestApproved,
    AlertEventType.SecretAccessRequestDenied,
    AlertEventType.SecretAccessRequestBypassed
  ],
  [AlertResourceType.SecretChangePolicy]: [
    AlertEventType.SecretChangeRequested,
    AlertEventType.SecretChangeRequestApproved,
    AlertEventType.SecretChangeRequestRejected,
    AlertEventType.SecretChangeRequestBypassed
  ],
  [AlertResourceType.SecretScanning]: [
    AlertEventType.SecretScanningSecretsDetected,
    AlertEventType.SecretScanningScanFailed
  ],
  [AlertResourceType.Gateway]: [AlertEventType.GatewayOffline]
};

export const POLICY_ALERT_RESOURCE_TYPES: Record<PolicyType, AlertResourceType> = {
  [PolicyType.AccessPolicy]: AlertResourceType.SecretAccessPolicy,
  [PolicyType.ChangePolicy]: AlertResourceType.SecretChangePolicy
};

// Resource types whose provider accepts plain email addresses as email channel recipients
export const ALERT_RESOURCE_TYPES_WITH_EMAIL_ADDRESSES: string[] = [
  AlertResourceType.PamFolder,
  AlertResourceType.SecretSync,
  AlertResourceType.SecretRotation,
  AlertResourceType.HoneyToken,
  AlertResourceType.SecretAccessPolicy,
  AlertResourceType.SecretChangePolicy
];

// Only secrets and secret scanning have a project-wide audience, so other resource types don't offer project
// recipients
export const ALERT_RESOURCE_TYPES_WITH_PROJECT_RECIPIENTS: string[] = [
  AlertResourceType.IdentityAuthentication,
  AlertResourceType.SecretReminder,
  AlertResourceType.SecretRotation,
  AlertResourceType.SecretSync,
  AlertResourceType.HoneyToken,
  AlertResourceType.SecretAccessPolicy,
  AlertResourceType.SecretChangePolicy,
  AlertResourceType.SecretScanning
];

// Only approval policies have approvers to alert.
export const ALERT_RESOURCE_TYPES_WITH_APPROVER_RECIPIENTS: string[] = [
  AlertResourceType.SecretAccessPolicy,
  AlertResourceType.SecretChangePolicy
];

// A new approval policy starts with these alerts on, so its approvers hear about requests and break-glass.
export const APPROVER_ALERT_EVENT_TYPES: AlertEventType[] = [
  AlertEventType.SecretAccessRequested,
  AlertEventType.SecretAccessRequestBypassed,
  AlertEventType.SecretChangeRequested,
  AlertEventType.SecretChangeRequestBypassed
];

export enum AlertChannelType {
  Email = "email",
  SlackApp = "slack-app",
  Slack = "slack",
  MicrosoftTeams = "microsoft-teams",
  Webhook = "webhook",
  PagerDuty = "pagerduty",
  IncidentIo = "incident-io"
}

export enum WebhookAuthType {
  Bearer = "bearer",
  Basic = "basic",
  Header = "header"
}

export const WEBHOOK_AUTH_FIELDS: Record<
  WebhookAuthType,
  {
    label: string;
    description: string;
    name?: { field: "basicUsername" | "authHeaderName"; label: string; placeholder: string };
    secret: {
      field: "authCredentials" | "basicPassword" | "authHeaderValue";
      label: string;
      hasSaved: "hasAuthCredentials" | "hasBasicPassword" | "hasAuthHeaderValue";
    };
  }
> = {
  [WebhookAuthType.Bearer]: {
    label: "Bearer Token",
    description: "Sends the token as Authorization: Bearer <token>.",
    secret: { field: "authCredentials", label: "Token", hasSaved: "hasAuthCredentials" }
  },
  [WebhookAuthType.Basic]: {
    label: "Basic Auth",
    description: "Sends the username and password as Authorization: Basic <credentials>.",
    name: { field: "basicUsername", label: "Username", placeholder: "Username" },
    secret: { field: "basicPassword", label: "Password", hasSaved: "hasBasicPassword" }
  },
  [WebhookAuthType.Header]: {
    label: "API Key",
    description: "Sends the key in the header you name, such as X-API-Key.",
    name: { field: "authHeaderName", label: "Header name", placeholder: "X-API-Key" },
    secret: { field: "authHeaderValue", label: "API key", hasSaved: "hasAuthHeaderValue" }
  }
};

export enum AlertPrincipalType {
  User = "user",
  Group = "group",
  Email = "email",
  ProjectMembers = "project-members",
  ProjectAdmins = "project-admins",
  Approvers = "approvers"
}

export const ALERT_PROJECT_RECIPIENT_LABELS = {
  [AlertPrincipalType.ProjectMembers]: "All Project Members",
  [AlertPrincipalType.ProjectAdmins]: "Project Admins",
  [AlertPrincipalType.Approvers]: "All Approvers"
} as const;

export enum AlertRunStatus {
  Success = "success",
  Partial = "partial",
  Failed = "failed"
}

export enum CertificateAlertResourceType {
  Application = "cert-manager.application",
  CertificateManager = "cert-manager",
  Signer = "cert-manager.signer",
  CertificateAuthority = "cert-manager.certificate-authority",
  CertificateSync = "cert-manager.certificate-sync"
}

export enum CertificateApplicationAlertEventType {
  Expiry = "cert-manager.application.certificate.expiry",
  Issuance = "cert-manager.application.certificate.issuance",
  Renewal = "cert-manager.application.certificate.renewal",
  Revocation = "cert-manager.application.certificate.revocation",
  SyncFailed = "cert-manager.application.certificate-sync.failed"
}

export enum SignerAlertEventType {
  CertificateExpiry = "cert-manager.signer.certificate.expiry"
}

export enum CaAlertEventType {
  CertificateExpiry = "cert-manager.certificate-authority.certificate.expiry"
}

export enum CertificateSyncAlertEventType {
  Failed = "cert-manager.certificate-sync.failed"
}

export type TCertificateAlertEventType =
  | CertificateApplicationAlertEventType
  | SignerAlertEventType
  | CaAlertEventType;

export enum CertificateManagerAlertEventType {
  Expiry = "cert-manager.certificate.expiry",
  Issuance = "cert-manager.certificate.issuance",
  Renewal = "cert-manager.certificate.renewal",
  Revocation = "cert-manager.certificate.revocation"
}

export const MIN_ALERT_BEFORE_DAYS = 1;
export const MAX_ALERT_BEFORE_DAYS = 90;
export const MAX_CERTIFICATE_ALERT_BEFORE_DAYS = 365;
export const MAX_CERTIFICATE_ALERT_FILTER_IDS = 100;

export const ALERT_RESOURCE_TYPE_LABELS: Record<AlertResourceType, string> = {
  [AlertResourceType.IdentityAuthentication]: "Machine Identity Authentication",
  [AlertResourceType.PamFolder]: "PAM Folder",
  [AlertResourceType.SecretReminder]: "Secret Reminder",
  [AlertResourceType.AuditLogStream]: "Audit Log Stream",
  [AlertResourceType.SecretRotation]: "Secret Rotation",
  [AlertResourceType.SecretSync]: "Secret Sync",
  [AlertResourceType.HoneyToken]: "Honey Token",
  [AlertResourceType.SecretAccessPolicy]: "Access Policy",
  [AlertResourceType.SecretChangePolicy]: "Change Policy",
  [AlertResourceType.SecretScanning]: "Secret Scanning",
  [AlertResourceType.Gateway]: "Gateway"
};

export const ALERT_EVENT_TYPE_LABELS: Record<AlertEventType, string> = {
  [AlertEventType.IdentityAuthenticationExpiry]: "Credential Expiration",
  [AlertEventType.IdentityAuthMethodChanged]: "Auth Method Change",
  [AlertEventType.PamAccessRequested]: "Access Requested",
  [AlertEventType.PamAccessRequestApproved]: "Request Approved",
  [AlertEventType.PamAccessRequestDenied]: "Request Denied",
  [AlertEventType.PamAccessRequestBypassed]: "Break-Glass Used",
  [AlertEventType.AuditLogStreamDeliveryFailed]: "Delivery Failure",
  [AlertEventType.SecretRotationFailed]: "Rotation Failure",
  [AlertEventType.SecretSyncFailed]: "Sync Failure",
  [AlertEventType.HoneyTokenTriggered]: "Honey Token Triggered",
  [AlertEventType.SecretAccessRequested]: "Access Requested",
  [AlertEventType.SecretAccessRequestApproved]: "Request Approved",
  [AlertEventType.SecretAccessRequestDenied]: "Request Denied",
  [AlertEventType.SecretAccessRequestBypassed]: "Break-Glass Used",
  [AlertEventType.SecretChangeRequested]: "Change Requested",
  [AlertEventType.SecretChangeRequestApproved]: "Request Approved",
  [AlertEventType.SecretChangeRequestRejected]: "Request Rejected",
  [AlertEventType.SecretChangeRequestBypassed]: "Merged Without Approval",
  [AlertEventType.SecretScanningSecretsDetected]: "Secrets Detected",
  [AlertEventType.SecretScanningScanFailed]: "Scan Failure",
  [AlertEventType.GatewayOffline]: "Gateway Offline"
};

export const ALERT_EVENT_TYPE_DESCRIPTIONS: Record<AlertEventType, string> = {
  [AlertEventType.IdentityAuthenticationExpiry]:
    "Notify a set number of days before a Universal Auth client secret or Token Auth access token expires.",
  [AlertEventType.IdentityAuthMethodChanged]:
    "Notify whenever an auth method is added, updated, or removed, or one of its credentials is created, updated, or revoked.",
  [AlertEventType.PamAccessRequested]:
    "Notify when someone requests access to an account in this folder.",
  [AlertEventType.PamAccessRequestApproved]:
    "Notify when an access request in this folder is approved.",
  [AlertEventType.PamAccessRequestDenied]:
    "Notify when an access request in this folder is denied.",
  [AlertEventType.PamAccessRequestBypassed]:
    "Notify when someone uses break-glass to access an account in this folder without approval.",
  [AlertEventType.AuditLogStreamDeliveryFailed]:
    "Notify when an external log stream fails to deliver audit log events after all retries.",
  [AlertEventType.SecretRotationFailed]:
    "Notify when a scheduled rotation fails after all of its retries.",
  [AlertEventType.SecretSyncFailed]:
    "Notify when a sync, import or remove fails after all of its retries.",
  [AlertEventType.HoneyTokenTriggered]:
    "Notify when someone uses the honey token's decoy credentials.",
  [AlertEventType.SecretAccessRequested]: "Notify when someone requests access under this policy.",
  [AlertEventType.SecretAccessRequestApproved]:
    "Notify when an access request under this policy is approved.",
  [AlertEventType.SecretAccessRequestDenied]:
    "Notify when an access request under this policy is denied.",
  [AlertEventType.SecretAccessRequestBypassed]:
    "Notify when someone uses break-glass to get access under this policy without approval.",
  [AlertEventType.SecretChangeRequested]:
    "Notify when someone opens a change request under this policy.",
  [AlertEventType.SecretChangeRequestApproved]:
    "Notify when a change request under this policy has all the approvals it needs.",
  [AlertEventType.SecretChangeRequestRejected]:
    "Notify when an approver rejects a change request under this policy.",
  [AlertEventType.SecretChangeRequestBypassed]:
    "Notify when someone merges a change request under this policy without the required approvals.",
  [AlertEventType.SecretScanningSecretsDetected]:
    "Notify when a scan finds a secret for the first time, or a push brings back a resolved one.",
  [AlertEventType.SecretScanningScanFailed]: "Notify when a scan fails after all of its retries.",
  [AlertEventType.GatewayOffline]:
    "Notify when a gateway stops responding to health checks. Sends once per outage, at most once an hour."
};

// Channel types a plan doesn't include, and the paywall shown when one is picked.
export type TAlertChannelPaywall = {
  lockedChannelTypes: AlertChannelType[];
  intent: UpgradeIntent;
  paywallKey: string;
};

export const ALERT_CHANNEL_TYPE_LABELS: Record<AlertChannelType, string> = {
  [AlertChannelType.Email]: "Email",
  [AlertChannelType.SlackApp]: "Slack",
  [AlertChannelType.Slack]: "Slack",
  [AlertChannelType.MicrosoftTeams]: "Microsoft Teams",
  [AlertChannelType.Webhook]: "Webhook",
  [AlertChannelType.PagerDuty]: "PagerDuty",
  [AlertChannelType.IncidentIo]: "incident.io"
};

export const MAX_SLACK_APP_CHANNELS = 20;

export const SLACK_CHANNEL_TYPES: AlertChannelType[] = [
  AlertChannelType.SlackApp,
  AlertChannelType.Slack
];

// A webhook Slack channel is added by switching a Slack card's method, so it has no menu entry of its own.
export const ADD_MENU_CHANNEL_TYPES = Object.values(AlertChannelType).filter(
  (channelType) => channelType !== AlertChannelType.Slack
);

export type TAlertSlackChannel = { id: string; name: string };

export type TAlertChannelRecipient = {
  principalType: AlertPrincipalType;
  principalId: string;
};

export type TAlertChannelEmbedded = {
  id: string;
  name: string;
  channelType: AlertChannelType;
  enabled: boolean;
  config: Record<string, unknown>;
  recipients: TAlertChannelRecipient[];
};

export type TAlertFilterValue = { id: string; name: string | null };

export type TAlert = {
  id: string;
  name: string;
  description: string | null;
  resourceType: string;
  resourceId: string | null;
  eventType: string;
  condition: {
    alertBefore?: string;
    dailyReminder?: boolean;
    applicationIds?: string[];
    profileIds?: string[];
    sources?: CertSource[];
    signerIds?: string[];
    caIds?: string[];
    syncIds?: string[];
    scanTriggers?: SecretScanningScanTrigger[];
  } | null;
  enabled: boolean;
  orgId: string;
  projectId: string | null;
  resourceName: string | null;
  filters?: Record<string, TAlertFilterValue[]>;
  channels: TAlertChannelEmbedded[];
  lastRun: { timestamp: string; status: AlertRunStatus } | null;
  createdAt: string;
  updatedAt: string;
};

export type TListAlertsDTO = {
  resourceType: string;
  projectId?: string;
  resourceId?: string;
};

export type TAlertChannelInput = {
  id?: string;
  name: string;
  channelType: AlertChannelType;
  config?: Record<string, unknown>;
  enabled?: boolean;
  recipients?: TAlertChannelRecipient[];
};

export type TCreateAlertDTO = {
  name: string;
  description?: string;
  resourceType: string;
  resourceId?: string | null;
  eventType: string;
  condition?: unknown;
  enabled?: boolean;
  projectId?: string | null;
  channels: TAlertChannelInput[];
};

export type TTestAlertChannelDTO = {
  resourceType: string;
  resourceId?: string | null;
  projectId?: string | null;
  alertId?: string;
  channelId?: string;
  channelType: AlertChannelType;
  config?: Record<string, unknown>;
  recipients?: TAlertChannelRecipient[];
  description?: string;
};

export type TTestAlertChannelResponse = {
  success: boolean;
  deliveredTo?: number;
  error?: string;
};

export type TUpdateAlertDTO = {
  alertId: string;
  name?: string;
  description?: string | null;
  condition?: unknown;
  enabled?: boolean;
  channels?: TAlertChannelInput[];
};

export const normalizeWebhookUrl = (url?: string) => {
  try {
    return new URL(url ?? "").href;
  } catch {
    return url ?? "";
  }
};

export const isWebhookUrlChanged = (channel: { id?: string; url?: string; savedUrl?: string }) =>
  Boolean(channel.id) && normalizeWebhookUrl(channel.url) !== normalizeWebhookUrl(channel.savedUrl);

export const channelFormSchema = z
  .object({
    id: z.string().optional(),
    channelType: z.nativeEnum(AlertChannelType),
    name: z.string().min(1, "Name is required").max(255),
    enabled: z.boolean().default(true),
    webhookUrl: z.string().optional(),
    url: z.string().optional(),
    signingSecret: z.string().optional(),
    signingSecretEnabled: z.boolean().optional(),
    authType: z.nativeEnum(WebhookAuthType).optional(),
    authCredentials: z.string().optional(),
    basicUsername: z.string().optional(),
    basicPassword: z.string().optional(),
    authHeaderName: z.string().optional(),
    authHeaderValue: z.string().optional(),
    headers: z
      .array(
        z.object({
          key: z.string().trim().min(1, "Header name is required"),
          value: z.string().min(1, "Header value is required")
        })
      )
      .default([]),
    integrationKey: z.string().optional(),
    token: z.string().optional(),
    workflowIntegrationId: z.string().optional(),
    slackChannels: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
    sendOneEmailToAllRecipients: z.boolean().optional(),
    recipients: z
      .array(
        z.object({
          principalType: z.nativeEnum(AlertPrincipalType),
          principalId: z.string()
        })
      )
      .default([]),
    hasWebhookUrl: z.boolean().optional(),
    hasSigningSecret: z.boolean().optional(),
    hasAuthCredentials: z.boolean().optional(),
    hasBasicPassword: z.boolean().optional(),
    hasAuthHeaderValue: z.boolean().optional(),
    hasIntegrationKey: z.boolean().optional(),
    hasToken: z.boolean().optional(),
    savedUrl: z.string().optional(),
    savedChannel: z
      .object({
        id: z.string(),
        channelType: z.nativeEnum(AlertChannelType),
        hasWebhookUrl: z.boolean()
      })
      .optional()
  })
  .superRefine((channel, ctx) => {
    const isNew = !channel.id;
    switch (channel.channelType) {
      case AlertChannelType.Email:
        if (channel.recipients.length === 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["recipients"],
            message: "Add at least one recipient"
          });
        }
        break;
      case AlertChannelType.SlackApp:
        if (!channel.workflowIntegrationId) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["workflowIntegrationId"],
            message: "Select a Slack integration"
          });
        } else if (!channel.slackChannels?.length) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["slackChannels"],
            message: "Select at least one Slack channel"
          });
        } else if (channel.slackChannels.length > MAX_SLACK_APP_CHANNELS) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["slackChannels"],
            message: `Select at most ${MAX_SLACK_APP_CHANNELS} Slack channels`
          });
        }
        break;
      case AlertChannelType.Slack:
      case AlertChannelType.MicrosoftTeams:
        if ((isNew || !channel.hasWebhookUrl) && !channel.webhookUrl) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["webhookUrl"],
            message: "Webhook URL is required"
          });
        }
        break;
      case AlertChannelType.Webhook: {
        const requireField = (field: keyof typeof channel, message: string, isSaved?: boolean) => {
          if (channel[field] || (isSaved && !isNew)) return;
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
        };

        requireField("url", "URL is required");
        if (channel.signingSecretEnabled) {
          requireField("signingSecret", "Signing secret is required", channel.hasSigningSecret);
        }
        if (channel.authType) {
          const { name, secret } = WEBHOOK_AUTH_FIELDS[channel.authType];
          if (name) requireField(name.field, `${name.label} is required`);
          requireField(
            secret.field,
            `${secret.label} is required`,
            channel[secret.hasSaved] && !isWebhookUrlChanged(channel)
          );
        }
        break;
      }
      case AlertChannelType.PagerDuty:
        if ((isNew || !channel.hasIntegrationKey) && !channel.integrationKey) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["integrationKey"],
            message: "Integration key is required"
          });
        }
        break;
      case AlertChannelType.IncidentIo:
        if (!channel.url) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["url"],
            message: "URL is required"
          });
        }
        if ((isNew || !channel.hasToken || isWebhookUrlChanged(channel)) && !channel.token) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["token"],
            message: "Token is required"
          });
        }
        break;
      default:
        break;
    }
  });

export type TChannelForm = z.infer<typeof channelFormSchema>;

// The part of an alert form the shared channel fields read and write.
export type TChannelsForm = { channels: TChannelForm[] };

// The limit `POST /api/v1/alerts`, `PATCH /api/v1/alerts/:alertId` and the channel test all enforce.
export const alertDescriptionFormSchema = z
  .string()
  .trim()
  .max(1000, "Description must be 1,000 characters or fewer");

const alertFormBaseSchema = z.object({
  name: z.string().min(1, "Name is required").max(255),
  description: z.string().max(1000).optional(),
  resourceType: z.nativeEnum(AlertResourceType),
  eventType: z.nativeEnum(AlertEventType),
  // Only the expiry event reads these; validated in superRefine so a hidden field can't block submit.
  alertBeforeDays: z.number().or(z.nan()),
  dailyReminder: z.boolean().default(false),
  // Only secret scanning alerts read this; empty means every kind of scan.
  scanTriggers: z.array(z.nativeEnum(SecretScanningScanTrigger)).default([]),
  enabled: z.boolean().default(true),
  channels: z.array(channelFormSchema).min(1, "At least one channel is required")
});

const alertBeforeDaysIssue = (days: number): string | null => {
  if (Number.isNaN(days)) return "Enter a number";
  if (!Number.isInteger(days)) return "Must be a whole number";
  if (days < MIN_ALERT_BEFORE_DAYS) return `Must be at least ${MIN_ALERT_BEFORE_DAYS} day`;
  if (days > MAX_ALERT_BEFORE_DAYS) return `Must be at most ${MAX_ALERT_BEFORE_DAYS} days`;
  return null;
};

export const alertFormSchema = alertFormBaseSchema.superRefine((form, ctx) => {
  if (form.eventType !== AlertEventType.IdentityAuthenticationExpiry) return;
  const message = alertBeforeDaysIssue(form.alertBeforeDays);
  if (message) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["alertBeforeDays"], message });
  }
});

export type TAlertForm = z.infer<typeof alertFormSchema>;
