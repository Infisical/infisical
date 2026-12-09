import {
  TAutoApprovalConfig,
  TAutoApprovalConfigResponse,
  TAutoApprovalInputValue,
  TAutoApprovalOutcome
} from "../../approvalPolicies/types";
import { OrderByDirection } from "../../generic/types";
import {
  PamAccessRequestDecision,
  PamAccessStatus,
  PamAccessType,
  PamAccountOrderBy,
  PamAccountType,
  PamAccountView,
  PamApproverType,
  PamDiscoverySchedule,
  PamDiscoveryType,
  PamFolderCallerAccess,
  PamHeartbeatStatus,
  PamNotificationEvent,
  PamPolicyType,
  PamResourcePermissionActions,
  PamResourcePermissionSub,
  PamRotationStatus,
  PamSessionStatus,
  SessionChannelType
} from "../enums";

export type TPamDiscoveryTypeOption = {
  type: PamDiscoveryType;
  name: string;
  icon: string;
  credentialAccountType: PamAccountType;
};

export type TPamDiscoverySource = {
  id: string;
  projectId: string;
  name: string;
  discoveryType: PamDiscoveryType;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
  credentialAccountId: string;
  discoveryConfiguration: Record<string, unknown>;
  schedule: PamDiscoverySchedule;
  lastRunAt?: string | null;
  lastRunStatus?: string | null;
  lastRunError?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type TPamDiscoveryRun = {
  id: string;
  discoverySourceId: string;
  status: string;
  triggeredBy: string;
  discoveredCount: number;
  newCount: number;
  dependencyCount?: number | null;
  newDependencyCount?: number | null;
  skippedAccountCount?: number | null;
  skippedDependencyCount?: number | null;
  errorMessage?: string | null;
  machineErrors?: { machine: string; error: string }[] | null;
  startedAt?: string | null;
  completedAt?: string | null;
  createdAt: string;
};

export type TPamDependency = {
  id: string;
  type: string;
  name: string;
  machine: string;
};

export type TPamDiscoveredAccount = {
  id: string;
  accountType: PamAccountType;
  name: string;
  fingerprint: string;
  createdAt: string;
  dependencyCount: number;
  dependencies: TPamDependency[];
};

// an imported account the source's latest scan no longer found. Informational only: nothing about the
// managed account is blocked, it's listed so an admin can decide whether to delete it.
export type TPamStaleAccount = {
  id: string;
  accountId: string;
  name: string;
  folderId: string | null;
  folderName: string | null;
  accountType: PamAccountType;
  lastDiscoveredAt: string | null;
};

export type TPamAccountDependency = TPamDependency & {
  data: Record<string, unknown> | null;
  rotationStatus: PamRotationStatus | null;
  lastRotatedAt: string | null;
  lastRotationMessage: string | null;
};

export type TCreatePamDiscoverySourceDTO = {
  discoveryType: PamDiscoveryType;
  name: string;
  credentialAccountId: string;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
  schedule: PamDiscoverySchedule;
  configuration?: Record<string, unknown>;
};

export type TUpdatePamDiscoverySourceDTO = {
  sourceId: string;
  discoveryType: PamDiscoveryType;
  name?: string;
  credentialAccountId?: string;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
  schedule?: PamDiscoverySchedule;
  configuration?: Record<string, unknown>;
};

export type TDeletePamDiscoverySourceDTO = { sourceId: string; discoveryType: PamDiscoveryType };
export type TTriggerPamDiscoveryScanDTO = { sourceId: string; discoveryType: PamDiscoveryType };
export type TImportPamDiscoveredAccountsDTO = {
  sourceId: string;
  folderId: string;
  accounts: {
    discoveredAccountId: string;
    templateId: string;
    name?: string;
    rotationAccountId?: string;
  }[];
};

export type TImportPamDiscoveredAccountResult = {
  discoveredAccountId: string;
  status: string;
  accountId?: string;
  name?: string;
  message?: string;
  rotationAccountId?: string;
  rotationStatus?: PamRotationStatus;
  rotationMessage?: string;
};

export type PamFolderPermissionSet = [
  PamResourcePermissionActions,
  PamResourcePermissionSub.PamResource
];

export enum PamFieldWidget {
  Text = "text",
  Number = "number",
  Boolean = "boolean",
  Select = "select",
  Textarea = "textarea",
  Password = "password"
}

export type TPamFieldCondition = { field: string; equals: string | boolean };

export type TPamFieldDescriptor = {
  key: string;
  label: string;
  widget: PamFieldWidget;
  required: boolean;
  secret: boolean;
  optional?: boolean;
  options?: { label: string; value: string; docsUrl?: string }[];
  defaultValue?: string | number | boolean;
  showWhen?: TPamFieldCondition;
  forceWhen?: { when: TPamFieldCondition; value: string | number | boolean; reason: string }[];
  tooltip?: string;
  description?: string;
  descriptionWhen?: TPamFieldCondition;
};

export type TPamPolicyDescriptor = {
  key: PamPolicyType;
  label: string;
  description: string;
};

export type TPamAccountTypeMetadata = {
  type: PamAccountType;
  name: string;
  icon: string;
  supportsWebAccess: boolean;
  requiresGateway: boolean;
  supportsDependencies: boolean;
  connectionStringSchemes?: string[];
  connectionFields: TPamFieldDescriptor[];
  credentialFields: TPamFieldDescriptor[];
  applicablePolicies: TPamPolicyDescriptor[];
};

export type TPamAccessResponse = {
  sessionId: string;
  accountType: string;
  metadata?: Record<string, string>;
};

// New model types

export enum PamAccountAccessibilityIssue {
  NoGateway = "no-gateway",
  NoRecordingConfig = "no-recording-config",
  NoCredential = "no-credential",
  NoApprovalConfig = "no-approval-config"
}

export const accountTypeRequiresRecording = (type: PamAccountType): boolean =>
  type === PamAccountType.Windows || type === PamAccountType.WindowsAd;

export type TPamAccountSettingsOverrides = {
  recordingS3Config?: { bucket: string; region?: string; keyPrefix?: string };
  recordingAzureBlobConfig?: { container: string; keyPrefix?: string };
};

export type TPamAccount = {
  id: string;
  name: string;
  description: string | null;
  folderId: string;
  folderName: string | null;
  templateId: string;
  templateName: string;
  templatePolicies: unknown;
  templateSettings: unknown;
  accountType: PamAccountType;
  gatewayId: string | null;
  gatewayPoolId: string | null;
  recordingConnectionId: string | null;
  settingsOverrides: TPamAccountSettingsOverrides | null;
  connectionDetails: Record<string, unknown>;
  // Non-secret credential fields only
  credentials: Record<string, unknown>;
  isAccessible: boolean;
  accessibilityIssues: PamAccountAccessibilityIssue[];
  // the latest discovery scan didn't find it. Informational only, nothing about the account is blocked.
  isStale: boolean;
  heartbeatStatus?: PamHeartbeatStatus | null;
  webAccessUnavailableReason?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type TPamAccountCredentials = {
  accountType: PamAccountType;
  credentials: Record<string, unknown>;
};

export type TGetPamAccountCredentialsDTO = {
  accountId: string;
  reason?: string;
  mfaSessionId?: string;
  deviceVerificationId?: string;
};

export type TPamFolder = {
  id: string;
  parentId?: string | null;
  name: string;
  description?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type TPamAccountTemplate = {
  id: string;
  name: string;
  description?: string | null;
  type: PamAccountType;
  policies: unknown;
  settings: unknown;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
  recordingConnectionId?: string | null;
  createdAt: string;
  updatedAt: string;
};

// Session log types

export type TPamCommandLog = {
  input: string;
  output: string;
  timestamp: string;
};

export type TSessionEvent = {
  timestamp: string;
  eventType: "input" | "output" | "resize" | "error";
  channelType?: SessionChannelType;
  data: string;
  // set by gateways that render the terminal before recording. absent on older recordings, whose data is raw terminal bytes
  rendered?: boolean;
  elapsedTime: number;
};

export type THttpRequestEvent = {
  timestamp: string;
  requestId: string;
  eventType: "request";
  headers: Record<string, string[]>;
  method: string;
  url: string;
  body?: string;
};

export type THttpResponseEvent = {
  timestamp: string;
  requestId: string;
  eventType: "response";
  headers: Record<string, string[]>;
  status: string;
  body?: string;
};

export type THttpEvent = THttpRequestEvent | THttpResponseEvent;

export type TPamSessionLog = TPamCommandLog | TSessionEvent | THttpEvent;

export type TPamSessionAiInsights = {
  summary: string;
  warnings: { text: string; logIndex?: number }[];
};

export type TPamSession = {
  id: string;
  accountId?: string | null;
  accountType: PamAccountType;
  accountName: string;
  folderId?: string | null;
  folderName?: string | null;
  resourceName?: string | null;
  selectedHost?: string | null;
  accessMethod?: string | null;
  userId?: string | null;
  identityId?: string | null;
  actorName: string;
  actorEmail: string;
  actorIp: string;
  actorUserAgent: string;
  status: PamSessionStatus;
  expiresAt?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  gatewayIdentityId?: string | null;
  gatewayId?: string | null;
  aiInsightsStatus?: string | null;
  aiInsightsError?: string | null;
  aiInsights?: TPamSessionAiInsights | null;
  reason?: string | null;
};

export type TAccessiblePamAccount = {
  id: string;
  name: string;
  description: string | null;
  folderId: string | null;
  templateId: string;
  folderName: string | null;
  templateName: string;
  accountType: PamAccountType;
  canLaunch: boolean;
  requiresApproval?: boolean;
  requireReason?: boolean;
  requireDevicePosture?: boolean;
  accessStatus?: PamAccessStatus;
  grantId?: string | null;
  grantExpiresAt?: string | null;
  // Required, unlike the fields above: every endpoint returning this shape sets them, and a mapping
  // site that quietly omitted them is what stopped the break-glass action from ever rendering.
  pendingRequestId: string | null;
  canBreakGlass: boolean;
  maxAccessDurationSeconds: number | null;
  credentialAccessStatus?: PamAccessStatus;
  credentialPendingRequestId?: string | null;
  disabledReason?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type TListAccessiblePamAccountsDTO = {
  offset?: number;
  limit?: number;
  search?: string;
  folderId?: string;
  accountType?: string;
};

// Account DTOs

export type TListPamAccountsDTO = {
  projectId: string;
  accountView?: PamAccountView;
  offset?: number;
  limit?: number;
  orderBy?: PamAccountOrderBy;
  orderDirection?: OrderByDirection;
  search?: string;
};

export type TCreatePamFolderDTO = {
  name: string;
  description?: string;
};

export type TUpdatePamFolderDTO = Partial<Pick<TPamFolder, "name" | "description">> & {
  folderId: string;
};

export type TDeletePamFolderDTO = {
  folderId: string;
};

export type TPamFolderWithCount = TPamFolder & {
  accountCount: number;
  // Only returned to org admins, who see every folder and can join one as admin.
  callerAccess?: PamFolderCallerAccess;
};

export type TCreatePamAccountDTO = {
  accountType: PamAccountType;
  name: string;
  description?: string;
  folderId: string;
  templateId: string;
  connectionDetails: Record<string, unknown>;
  credentials: Record<string, unknown>;
  gatewayId?: string;
  gatewayPoolId?: string;
  recordingConnectionId?: string;
};

export type TUpdatePamAccountDTO = {
  accountId: string;
  accountType: PamAccountType;
  name?: string;
  description?: string | null;
  folderId?: string;
  templateId?: string;
  connectionDetails?: Record<string, unknown>;
  credentials?: Record<string, unknown>;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
  recordingConnectionId?: string | null;
  settingsOverrides?: TPamAccountSettingsOverrides | null;
};

export type TDeletePamAccountDTO = {
  accountId: string;
  accountType: PamAccountType;
};

export type TPamAccountTemplateWithCount = TPamAccountTemplate & { accountCount: number };

export type TPamAccountTemplateDetail = TPamAccountTemplate & {
  accountCount: number;
  rotationImpact: { willRotate: number; needsRotationAccount: number };
};

export type TListPamAccountTemplatesDTO = {
  search?: string;
  type?: PamAccountType;
};

export type TCreatePamAccountTemplateDTO = {
  name: string;
  description?: string;
  type: PamAccountType;
  policies?: Record<string, unknown>;
  settings?: Record<string, unknown>;
};

export type TUpdatePamAccountTemplateDTO = {
  templateId: string;
  name?: string;
  description?: string | null;
  policies?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
  recordingConnectionId?: string | null;
};

export type TDeletePamAccountTemplateDTO = {
  templateId: string;
};

export type TPamMember = {
  membershipId: string;
  userId?: string | null;
  identityId?: string | null;
  groupId?: string | null;
  role: string;
  isActive: boolean;
  expiresAt?: string | null;
  createdAt: string;
};

// Identity members come back enriched with the identity's name and scope
export type TPamIdentityMember = TPamMember & {
  name: string;
  identityProjectId?: string | null;
  identityOrgId?: string | null;
};

export type TPamResourceRole = {
  slug: string;
  name: string;
  isDefault?: boolean;
  description?: string;
};

export type TPamMembersData = {
  users: TPamMember[];
  groups: TPamMember[];
  identities: TPamMember[];
};

export type TAddAccountUserMemberDTO = {
  accountId: string;
  userId: string;
  role: string;
  expiry?: string | null;
};

export type TUpdateAccountMemberRoleDTO = {
  accountId: string;
  userId: string;
  role: string;
};

export type TRemoveAccountMemberDTO = {
  accountId: string;
  userId: string;
};

export type TAddAccountGroupMemberDTO = {
  accountId: string;
  groupId: string;
  role: string;
  expiry?: string | null;
};

export type TUpdateAccountGroupMemberRoleDTO = {
  accountId: string;
  groupId: string;
  role: string;
};

export type TRemoveAccountGroupMemberDTO = {
  accountId: string;
  groupId: string;
};

export type TAddFolderUserMemberDTO = {
  folderId: string;
  userId: string;
  role: string;
  expiry?: string | null;
};

export type TUpdateFolderMemberRoleDTO = {
  folderId: string;
  userId: string;
  role: string;
};

export type TRemoveFolderMemberDTO = {
  folderId: string;
  userId: string;
};

export type TAddFolderGroupMemberDTO = {
  folderId: string;
  groupId: string;
  role: string;
  expiry?: string | null;
};

export type TUpdateFolderGroupMemberRoleDTO = {
  folderId: string;
  groupId: string;
  role: string;
};

export type TRemoveFolderGroupMemberDTO = {
  folderId: string;
  groupId: string;
};

export type TAddAccountIdentityMemberDTO = {
  accountId: string;
  identityId: string;
  role: string;
  expiry?: string | null;
};

export type TUpdateAccountIdentityMemberRoleDTO = {
  accountId: string;
  identityId: string;
  role: string;
};

export type TRemoveAccountIdentityMemberDTO = {
  accountId: string;
  identityId: string;
};

export type TAddFolderIdentityMemberDTO = {
  folderId: string;
  identityId: string;
  role: string;
  expiry?: string | null;
};

export type TUpdateFolderIdentityMemberRoleDTO = {
  folderId: string;
  identityId: string;
  role: string;
};

export type TRemoveFolderIdentityMemberDTO = {
  folderId: string;
  identityId: string;
};

export type TAddPamProductIdentityMemberDTO = {
  identityId: string;
  role: string;
  projectId: string;
};

export type TUpdatePamProductIdentityMemberDTO = {
  identityId: string;
  role: string;
  projectId: string;
};

export type TRemovePamProductIdentityMemberDTO = {
  identityId: string;
  projectId: string;
};

export type TAddPamProductUserMemberDTO = {
  userIds?: string[];
  emails?: string[];
  role: string;
  projectId: string;
};

export type TAddPamProductGroupMemberDTO = {
  groupId: string;
  role: string;
  projectId: string;
};

export type TUpdatePamProductUserMemberDTO = {
  userId: string;
  role: string;
  projectId: string;
};

export type TUpdatePamProductGroupMemberDTO = {
  groupId: string;
  role: string;
  projectId: string;
};

// Credential rotation

export type TPamPasswordRequirements = {
  length: number;
  required: { lowercase: number; uppercase: number; digits: number; symbols: number };
  allowedSymbols?: string;
};

export type TPamAccountHeartbeat = {
  enabled: boolean;
  intervalSeconds: number | null;
  status: PamHeartbeatStatus | null;
  lastCheckedAt: string | null;
  lastHealthyAt: string | null;
  nextCheckAt: string | null;
  templateName: string;
  lastMessage: string | null;
};

export type TPamAccountRotation = {
  enabled: boolean;
  intervalSeconds: number | null;
  passwordRequirements: TPamPasswordRequirements | null;
  rotationAccountId: string | null;
  rotationAccountName: string | null;
  lastRotatedAt: string | null;
  rotationStatus: PamRotationStatus | null;
  lastRotationError: string | null;
  isReady: boolean;
  sharedIdentity: { id: string; name: string; discoverySources: string[] }[];
};

export type TPamRotationCandidateGroup = {
  folderId: string | null;
  folderName: string | null;
  accounts: { id: string; name: string; host: string }[];
};

export type TUpdatePamAccountRotationDTO = {
  accountId: string;
  rotationAccountId: string | null;
};

export type TRotatePamAccountDTO = {
  accountId: string;
};

// Access Requests / Approvals

export type TPamAccessRequest = {
  id: string;
  projectId: string;
  policyId: string;
  requesterId: string | null;
  // Set instead of requesterId when a machine identity raised the request
  machineIdentityId?: string | null;
  requesterName: string;
  requesterEmail: string;
  type: string;
  status: string;
  justification: string | null;
  currentStep: number;
  requestData: {
    version: number;
    requestData: {
      accountId: string;
      folderId: string;
      reason?: string;
      duration: string;
      accessType?: PamAccessType;
    };
  } | null;
  expiresAt: string | null;
  scopeType: string | null;
  scopeId: string | null;
  createdAt: string;
  updatedAt: string;
  // joined fields (populated by backend list endpoints)
  accountName?: string;
  accountType?: PamAccountType;
  folderName?: string;
  host?: string;
  accessType?: PamAccessType;
  maxAccessDurationSeconds?: number | null;
  grantId?: string | null;
  grantExpiresAt?: string | null;
  grantCreatedAt?: string | null;
  grantStatus?: string | null;
  isBreakGlass?: boolean;
  bypassReason?: string | null;
  autoApprovedAt?: string | null;
  autoApproval?: TAutoApprovalOutcome | null;
};

export type TPamNotificationConfig = {
  workflowIntegrationId: string;
  channels: { id: string; name: string }[];
  events: PamNotificationEvent[];
};

export type TPamApprovalConfig = {
  steps: {
    approvers: { type: PamApproverType; id: string }[];
  }[];
  notificationConfigs: (TPamNotificationConfig & {
    id: string;
    integration: string;
    integrationSlug: string;
  })[];
  breakGlassUsers: { type: PamApproverType; id: string }[];
  autoApproval: TAutoApprovalConfigResponse;
  emailApproversOnRequest: boolean;
  slackApprovers: TPamSlackApproversConfig & { integrationSlug: string | null };
};

export type TPamSlackApproversConfig = {
  workflowIntegrationId: string | null;
  allowDecisions: boolean;
};

export enum SlackDirectMessageReadiness {
  Ready = "ready",
  NeedsReconnect = "needs-reconnect",
  InstanceNotConfigured = "instance-not-configured"
}

export type TPamSlackApproverMatches = {
  readiness: SlackDirectMessageReadiness;
  approvers: {
    type: PamApproverType;
    id: string;
    matched: number;
    total: number;
    checked: boolean;
    slackHandle: string | null;
  }[];
};

export type TPamAccessGrant = {
  id: string;
  requestId: string;
  granteeUserId: string | null;
  status: string;
  expiresAt: string | null;
  revokedAt: string | null;
  attributes: {
    accountId?: string;
    folderId?: string;
  } | null;
  createdAt: string;
};

export type TCreatePamAccessRequestDTO = {
  breakGlass?: boolean;
  accountId: string;
  reason?: string;
  duration: string;
  accessType?: PamAccessType;
  autoApprovalInputs?: TAutoApprovalInputValue[];
  deviceVerificationId?: string;
};

export type TReviewPamAccessRequestDTO = {
  requestId: string;
  status: PamAccessRequestDecision;
  comment?: string;
};

export type TRevokePamAccessRequestDTO = {
  grantId: string;
};

export type TBreakGlassPamAccessRequestDTO = {
  requestId: string;
  bypassReason: string;
};

export type TCancelPamAccessRequestDTO = {
  requestId: string;
};

export type TSetPamApprovalConfigDTO = {
  folderId: string;
  steps: {
    approvers: { type: PamApproverType; id: string }[];
  }[];
  notificationConfigs?: TPamNotificationConfig[];
  breakGlassUsers?: { type: PamApproverType; id: string }[];
  // Omit to leave the folder's auto-approval rules unchanged
  autoApproval?: TAutoApprovalConfig;
  emailApproversOnRequest?: boolean;
  slackApprovers?: TPamSlackApproversConfig;
};

export const PAM_DEVICE_VERIFICATION_REQUIRED = "DEVICE_VERIFICATION_REQUIRED";

export enum PamDeviceVerificationStatus {
  Pending = "pending",
  Passed = "passed",
  Failed = "failed",
  Error = "error",
  Expired = "expired"
}

export type TPamDeviceVerificationTicket = {
  id: string;
  code: string;
  expiresAt: string;
};

export type TPamDeviceVerification = {
  id: string;
  status: PamDeviceVerificationStatus;
  message?: string;
  validForSeconds?: number;
};
