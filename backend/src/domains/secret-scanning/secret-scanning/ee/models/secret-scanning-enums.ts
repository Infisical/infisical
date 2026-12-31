export enum SecretScanningDataSource {
  GitHub = "github",
  Bitbucket = "bitbucket",
  GitLab = "gitlab"
}

export enum SecretScanningScanStatus {
  Completed = "completed",
  Failed = "failed",
  Queued = "queued",
  Scanning = "scanning"
}

export enum SecretScanningScanType {
  Historical = "historical",
  Realtime = "realtime"
}

export enum SecretScanningScanTrigger {
  Manual = "manual",
  ResourcesAdded = "resources-added",
  Push = "push",
  PullRequest = "pull-request"
}

export enum SecretScanningFindingStatus {
  Resolved = "resolved",
  Unresolved = "unresolved",
  FalsePositive = "false-positive",
  Ignore = "ignore"
}

export enum SecretScanningFindingOrderBy {
  LastDetectedAt = "lastDetectedAt",
  CreatedAt = "createdAt",
  Rule = "rule",
  ResourceName = "resourceName",
  // deprecated: a finding can have several authors, so this sorts by its first location's author
  Author = "author",
  Status = "status",
  LocationCount = "locationCount"
}

export enum SecretScanningResourceOrderBy {
  Name = "name",
  Status = "status",
  LastScanned = "lastScanned"
}

export enum SecretScanningFindingSeverity {
  High = "high",
  Medium = "medium",
  Low = "low"
}

export enum SecretScanningFindingConfidence {
  High = "high",
  Medium = "medium",
  Low = "low"
}

export enum DataSourceWebhookChange {
  None = "none",
  Create = "create",
  Remove = "remove"
}

export enum PushDecision {
  IgnoreNewCommitsDisabled = "ignore-new-commits-disabled",
  IgnoreDiscoveryDisabled = "ignore-discovery-disabled",
  ScanDiff = "scan-diff",
  Add = "add",
  AddAndScanDiff = "add-and-scan-diff",
  AddAndScanHistory = "add-and-scan-history"
}

export enum PullRequestDecision {
  IgnoreNewCommitsDisabled = "ignore-new-commits-disabled",
  IgnoreDiscoveryDisabled = "ignore-discovery-disabled",
  Check = "check",
  AddAndCheck = "add-and-check"
}
