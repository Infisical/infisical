import type { FeedbackSurveySentProperties } from "./feedback";

export const AnalyticsEvent = {
  SecretsOverviewViewed: "Secrets Overview Viewed",
  SecretsOverviewLoaded: "Secrets Overview Loaded",
  SecretsOverviewInteraction: "Secrets Overview Interaction",
  SecretsOverviewFlowProgressed: "Secrets Overview Flow Progressed",
  SecretsOverviewAnnotationProgressed: "Secrets Overview Annotation Progressed",
  SecretsActivationModalViewed: "Secrets Activation Modal Viewed",
  SecretsActivationModalMembersInvited: "Secrets Activation Modal Members Invited",
  SecretsActivationModalDismissed: "Secrets Activation Modal Dismissed",
  PaywallViewed: "Paywall Viewed",
  PaywallUpgradeClicked: "Paywall Upgrade Clicked",
  FolderAccessSheetOpened: "Folder Access Sheet Opened",
  FolderAccessAddSheetOpened: "Folder Access Add Sheet Opened",
  FolderAccessChanged: "Folder Access Changed",
  SecretsAddResourceMenuOpened: "Secrets Add Resource Menu Opened",
  SecretsAddResourceActionSelected: "Secrets Add Resource Action Selected",
  ThemePreferenceChanged: "Theme Preference Changed",
  SignupFlowCompleted: "Signup Flow Completed",
  BillingCancellationReasonSubmitted: "Billing Cancellation Reason Submitted",
  OnboardingResourceClicked: "Onboarding Resource Clicked",
  OnboardingDocumentationClicked: "Onboarding Documentation Clicked",
  SignupMfaPromptViewed: "Signup MFA Prompt Viewed",
  SignupMfaPromptResolved: "Signup MFA Prompt Resolved",
  SecretScanningOpened: "Secret Scanning Opened",
  AgentVaultRedirectClicked: "Agent Vault Redirect Clicked",
  NativeIntegrationCreationBlockedModalViewed: "Native Integration Creation Blocked Modal Viewed",
  SecretApprovalReviewSubmitted: "Secret Approval Review Submitted",
  FeedbackSurveySent: "survey sent",
  V4SwitchedOn: "V4 Switched On",
  V4SwitchedOff: "V4 Switched Off",
  V4DailySession: "V4 Daily Session",
  V4ShoutViewed: "V4 Shout Viewed",
  V4ShoutDismissed: "V4 Shout Dismissed",
  V4WelcomeViewed: "V4 Welcome Viewed",
  V4WelcomeDismissed: "V4 Welcome Dismissed"
} as const;

export type OverviewCountBucket = "0" | "1" | "2-5" | "6-20" | "21-100" | "101+";

export type OverviewResourceType =
  | "secret"
  | "folder"
  | "dynamic-secret"
  | "secret-rotation"
  | "honey-token"
  | "proxied-service"
  | "secret-import"
  | "secret-sync"
  | "mixed";

export type OverviewInteractionProperties = {
  action:
    | "environment-selection"
    | "search-started"
    | "search-cleared"
    | "search-all-folders"
    | "resource-filter"
    | "tag-filter"
    | "clear-tags"
    | "folder-navigation"
    | "selection"
    | "select-page"
    | "reveal"
    | "hide"
    | "expand-all"
    | "collapse-all"
    | "pagination"
    | "sort"
    | "history"
    | "bulk-tags"
    | "bulk-move"
    | "create-entry"
    | "import-entry";
  source: "header" | "row" | "bulk" | "breadcrumb" | "search" | "empty-state";
  resourceType?: OverviewResourceType;
  countBucket?: OverviewCountBucket;
};

export type OverviewFlowProperties = {
  action: "create" | "update" | "delete" | "import" | "export" | "copy" | "commit" | "discard";
  resourceType: OverviewResourceType;
  source:
    | "menu"
    | "empty-state"
    | "quick-add"
    | "form"
    | "row"
    | "bulk"
    | "paste"
    | "drop"
    | "upload"
    | "breadcrumb"
    | "header";
  phase:
    | "opened"
    | "input-received"
    | "submitted"
    | "canceled"
    | "staged"
    | "approval-requested"
    | "response-received"
    | "partial-response"
    | "failed"
    | "discarded"
    | "empty"
    | "clipboard-written"
    | "download-started";
  countBucket?: OverviewCountBucket;
  approvalCountBucket?: OverviewCountBucket;
  responseCountBucket?: OverviewCountBucket;
  failureCountBucket?: OverviewCountBucket;
  folderResponseCountBucket?: OverviewCountBucket;
  folderFailureCountBucket?: OverviewCountBucket;
  provenance?: "committed" | "pending";
  destination?: "clipboard" | "download" | "environment";
  commitKind?: "single" | "batch";
};

export type OverviewAnnotationType = "comment" | "tags" | "reminder" | "metadata";

export type OverviewAnnotationEntryPoint = "name-cell-icon" | "annotate-menu" | "quick-add";

export type OverviewAnnotationProperties = {
  annotationType: OverviewAnnotationType;
  entryPoint: OverviewAnnotationEntryPoint;
  phase: "opened" | "submitted" | "staged" | "canceled";
  change?: "added" | "edited" | "removed";
};

export type OverviewScopeProperties = {
  projectId: string;
  route: "/organizations/$orgId/projects/secret-management/$projectId/overview";
  environmentMode: "none" | "single" | "multiple";
  folderScope: "root" | "nested";
};

export type SecretsActivationProperties = {
  projectId: string;
  projectType?:
    | "secret-manager"
    | "cert-manager"
    | "kms"
    | "secret-scanning"
    | "pam"
    | "agent-vault";
  presentation: "modal" | "card";
  experiment_variant: "control" | "card" | null;
  "$feature/secrets-activation-presentation": "control" | "card" | null;
};

type PaywallProperties = {
  paywallKey: string;
  paywallText: string;
  route: string;
  isEnterpriseFeature: boolean;
  plan: string;
};

export type FolderAccessSheetSource = "overview_breadcrumb" | "overview_folder_row";

type FolderAccessSheetOpenedProperties = {
  source: FolderAccessSheetSource;
  projectId: string;
};

export type FolderAccessAddSheetSource = "card_header" | "empty_state";

type FolderAccessAddSheetOpenedProperties = {
  source: FolderAccessAddSheetSource;
  actorType: "user" | "identity";
  projectId: string;
};

export type FolderAccessChangeSource =
  | FolderAccessSheetSource
  | "access_control_member"
  | "access_control_identity";

type FolderAccessChangedProperties = {
  source: FolderAccessChangeSource;
  action: "added" | "updated" | "removed";
  actorType: "user" | "identity";
  projectId: string;
};

export type SecretsAddResourceMenuSource = "toolbar" | "object-type";
export type SecretsAddResourceMenuLevel = "root" | "more";
export type SecretsAddResourceEnvironmentMode = "single" | "multiple";
export type SecretsAddResourceAction =
  | "secret"
  | "upload-secrets"
  | "folder"
  | "dynamic-secret"
  | "secret-rotation"
  | "honey-token"
  | "proxied-service"
  | "secret-import"
  | "copy-secrets"
  | "secret-sync"
  | "import-from-vault"
  | "import-from-doppler";

type SecretsAddResourceMenuOpenedProperties = {
  projectId: string;
  source: SecretsAddResourceMenuSource;
  menuLevel: SecretsAddResourceMenuLevel;
  environmentMode: SecretsAddResourceEnvironmentMode;
};

type SecretsAddResourceActionSelectedProperties = {
  projectId: string;
  source: SecretsAddResourceMenuSource;
  action: SecretsAddResourceAction;
  environmentMode: SecretsAddResourceEnvironmentMode;
};

export type BillingCancellationAction = "remove_product" | "cancel_subscription" | "cancel_trial";

type BillingCancellationReasonSubmittedProperties = {
  action: BillingCancellationAction;
  productId: string;
  reason: string;
  comment?: string;
};

export type OnboardingResource = "github" | "discussions" | "youtube";

export type OnboardingResourceClickedProperties = {
  resource: OnboardingResource;
};

export type SecretScanningOpenedProperties = {
  hasSecretScanning: boolean;
  plan: string;
};

export type AgentVaultRedirectSource = "agent-proxy-moved-modal";

export type AgentVaultRedirectAction = "go-to-agent-vault";

type AgentVaultRedirectClickedProperties = {
  projectId: string;
  source: AgentVaultRedirectSource;
  action: AgentVaultRedirectAction;
};

type NativeIntegrationCreationBlockedModalViewedProperties = {
  projectId: string;
  projectType: string;
};

export type SecretApprovalReviewSubmittedProperties = {
  projectId: string;
  mode: "bulk" | "single";
  decision: "approved" | "rejected";
  requestCount: number;
  entryPoint: "request-detail" | "bulk-review-sheet";
  mergeRequested: boolean;
};

export type V4ExposureReason = "rollout" | "flag" | "rollout-and-flag";

export type V4ShoutProperties = {
  rolloutBucket: number;
  rolloutPercentage: number;
  exposure: V4ExposureReason;
};

export type SignupMfaPromptEntry = "org-created" | "joined-org";

export type SignupMfaPromptViewedProperties = { entry: SignupMfaPromptEntry };

export type SignupMfaPromptResolvedProperties = {
  entry: SignupMfaPromptEntry;
  outcome: "enabled" | "skipped" | "failed";
  method: "totp" | "webauthn" | "none";
};

export type OrganizationAnalyticsEventMap = {
  [AnalyticsEvent.SecretsActivationModalViewed]: SecretsActivationProperties;
  [AnalyticsEvent.SecretsActivationModalMembersInvited]: SecretsActivationProperties & {
    invitedCount: number;
  };
  [AnalyticsEvent.SecretsActivationModalDismissed]: SecretsActivationProperties;
  [AnalyticsEvent.SecretsOverviewViewed]: OverviewScopeProperties;
  [AnalyticsEvent.SecretsOverviewLoaded]: OverviewScopeProperties & {
    resourceCountBucket: OverviewCountBucket;
    state: "empty" | "populated";
  };
  [AnalyticsEvent.SecretsOverviewInteraction]: OverviewScopeProperties &
    OverviewInteractionProperties;
  [AnalyticsEvent.SecretsOverviewFlowProgressed]: OverviewScopeProperties & OverviewFlowProperties;
  [AnalyticsEvent.SecretsOverviewAnnotationProgressed]: OverviewScopeProperties &
    OverviewAnnotationProperties;
  [AnalyticsEvent.PaywallViewed]: PaywallProperties;
  [AnalyticsEvent.PaywallUpgradeClicked]: PaywallProperties;
  [AnalyticsEvent.FolderAccessSheetOpened]: FolderAccessSheetOpenedProperties;
  [AnalyticsEvent.FolderAccessAddSheetOpened]: FolderAccessAddSheetOpenedProperties;
  [AnalyticsEvent.FolderAccessChanged]: FolderAccessChangedProperties;
  [AnalyticsEvent.SecretsAddResourceMenuOpened]: SecretsAddResourceMenuOpenedProperties;
  [AnalyticsEvent.SecretsAddResourceActionSelected]: SecretsAddResourceActionSelectedProperties;
  [AnalyticsEvent.BillingCancellationReasonSubmitted]: BillingCancellationReasonSubmittedProperties;
  [AnalyticsEvent.OnboardingResourceClicked]: OnboardingResourceClickedProperties;
  [AnalyticsEvent.SignupMfaPromptViewed]: SignupMfaPromptViewedProperties;
  [AnalyticsEvent.SignupMfaPromptResolved]: SignupMfaPromptResolvedProperties;
  [AnalyticsEvent.SecretScanningOpened]: SecretScanningOpenedProperties;
  [AnalyticsEvent.AgentVaultRedirectClicked]: AgentVaultRedirectClickedProperties;
  [AnalyticsEvent.NativeIntegrationCreationBlockedModalViewed]: NativeIntegrationCreationBlockedModalViewedProperties;
  [AnalyticsEvent.SecretApprovalReviewSubmitted]: SecretApprovalReviewSubmittedProperties;
  [AnalyticsEvent.FeedbackSurveySent]: FeedbackSurveySentProperties;
  [AnalyticsEvent.V4SwitchedOn]: V4SwitchedProperties;
  [AnalyticsEvent.V4SwitchedOff]: V4SwitchedProperties;
  [AnalyticsEvent.V4DailySession]: Record<string, never>;
  [AnalyticsEvent.V4ShoutViewed]: V4ShoutProperties;
  [AnalyticsEvent.V4ShoutDismissed]: V4ShoutProperties;
  [AnalyticsEvent.V4WelcomeViewed]: Record<string, never>;
  [AnalyticsEvent.V4WelcomeDismissed]: Record<string, never>;
};

export type OrganizationAnalyticsEvent = keyof OrganizationAnalyticsEventMap;

export type UiVersion = "v4";

export type V4SwitchSource =
  | "settings-card"
  | "account-menu"
  | "top-bar"
  | "shout"
  | "legacy-notice"
  | "other";

export type V4SwitchedProperties = {
  source: V4SwitchSource;
  // True when the person had not chosen a UI and the default-to-v4 cohort was showing them v4.
  defaulted: boolean;
};

export type ThemePreferenceChangedProperties = {
  source: "command-menu" | "navbar-toggle" | "profile-menu";
  theme: "dark" | "light" | "system";
  resolvedTheme: "dark" | "light";
};

export type SignupFlowCompletedProperties = {
  signupMethod: "email" | "sso";
  signupFlowVariant: "control" | "test" | "unassigned";
};
