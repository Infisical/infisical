import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

export enum NotificationType {
  ACCESS_APPROVAL_REQUEST = "access-approval-request",
  ACCESS_APPROVAL_REQUEST_UPDATED = "access-approval-request-updated",
  ACCESS_POLICY_BYPASSED = "access-policy-bypassed",
  PAM_ACCESS_POLICY_BYPASSED = "pam-access-policy-bypassed",
  SECRET_CHANGE_REQUEST = "secret-change-request",
  SECRET_CHANGE_POLICY_BYPASSED = "secret-change-policy-bypassed",
  SECRET_ROTATION_FAILED = "secret-rotation-failed",
  SECRET_SCANNING_SECRETS_DETECTED = "secret-scanning-secrets-detected",
  SECRET_SCANNING_SCAN_FAILED = "secret-scanning-scan-failed",
  LOGIN_FROM_NEW_DEVICE = "login-from-new-device",
  ADMIN_SSO_BYPASS = "admin-sso-bypass",
  IMPORT_STARTED = "import-started",
  IMPORT_SUCCESSFUL = "import-successful",
  IMPORT_FAILED = "import-failed",
  DIRECT_PROJECT_ACCESS_ISSUED_TO_ADMIN = "direct-project-access-issued-to-admin",
  PAM_FOLDER_ADMIN_ACCESS_ISSUED = "pam-folder-admin-access-issued",
  PROJECT_ACCESS_REQUEST = "project-access-request",
  PROJECT_INVITATION = "project-invitation",
  SECRET_SYNC_FAILED = "secret-sync-failed",
  PKI_SYNC_FAILED = "pki-sync-failed",
  GATEWAY_HEALTH_ALERT = "gateway-health-alert",
  RELAY_HEALTH_ALERT = "relay-health-alert",
  APPROVAL_REQUIRED = "approval-required",
  APPROVED_ACTION_FAILED = "approved-action-failed",
  PKI_ALERT_CHANNEL_FAILED = "pki-alert-channel-failed",
  CREDENTIAL_ROTATION_FAILED = "credential-rotation-failed",
  AUDIT_LOG_MIGRATION_RECOMMENDED = "audit-log-migration-recommended",
  NATIVE_INTEGRATION_DEPRECATED = "native-integration-deprecated",
  LEGACY_PKI_DEPRECATED = "legacy-pki-deprecated",
  SIGNER_REVOKE_REFUSED = "signer-revoke-refused",
  HONEY_TOKEN_TRIGGERED = "honey-token-triggered"
}

// The columns are varchar(255), which counts characters, not UTF-16 units.
const MAX_TITLE_LENGTH = 255;
const MAX_LINK_LENGTH = 255;

const RETENTION_MONTHS = 3;

const characterCount = (value: string) => [...value].length;

export type TUserNotificationRecord = {
  id: string;
  userId: string;
  orgId: string | null;
  type: NotificationType;
  title: string;
  body: string | null;
  link: string | null;
  isRead: boolean;
  createdAt: Date;
  updatedAt: Date;
};

// One message in one user's in-app inbox. Without an org it shows in every org the user opens; with one, only
// there, which an org-scoped link needs to resolve.
export class UserNotification {
  private constructor(
    readonly id: string,
    readonly userId: string,
    readonly orgId: string | null,
    readonly type: NotificationType,
    readonly title: string,
    readonly body: string | null,
    readonly link: string | null,
    private read: boolean,
    readonly createdAt: Date,
    private lastChangedAt: Date
  ) {}

  static create(input: {
    userId: string;
    orgId?: string | null;
    type: NotificationType;
    title: string;
    body?: string | null;
    link?: string | null;
  }): UserNotification {
    if (characterCount(input.title) > MAX_TITLE_LENGTH) {
      throw new RuleViolationError({
        message: `Notification title cannot be longer than ${MAX_TITLE_LENGTH} characters`
      });
    }
    if (input.link && characterCount(input.link) > MAX_LINK_LENGTH) {
      throw new RuleViolationError({
        message: `Notification link cannot be longer than ${MAX_LINK_LENGTH} characters`
      });
    }

    const now = new Date();
    return new UserNotification(
      randomUUID(),
      input.userId,
      input.orgId ?? null,
      input.type,
      input.title,
      input.body ?? null,
      input.link ?? null,
      false,
      now,
      now
    );
  }

  static restore(record: TUserNotificationRecord): UserNotification {
    return new UserNotification(
      record.id,
      record.userId,
      record.orgId,
      record.type,
      record.title,
      record.body,
      record.link,
      record.isRead,
      record.createdAt,
      record.updatedAt
    );
  }

  // Anything created before this is past retention: no longer listed, and removed by the next prune.
  static retentionCutoff(now: Date): Date {
    const cutoff = new Date(now);
    cutoff.setMonth(cutoff.getMonth() - RETENTION_MONTHS);
    return cutoff;
  }

  get isRead(): boolean {
    return this.read;
  }

  get updatedAt(): Date {
    return this.lastChangedAt;
  }

  belongsTo(userId: string): boolean {
    return this.userId === userId;
  }

  isVisibleIn(orgId: string): boolean {
    return this.orgId === null || this.orgId === orgId;
  }

  isExpired(now: Date): boolean {
    return this.createdAt < UserNotification.retentionCutoff(now);
  }

  markAsRead(): void {
    this.read = true;
    this.lastChangedAt = new Date();
  }

  markAsUnread(): void {
    this.read = false;
    this.lastChangedAt = new Date();
  }

  toJSON(): TUserNotificationRecord {
    return {
      id: this.id,
      userId: this.userId,
      orgId: this.orgId,
      type: this.type,
      title: this.title,
      body: this.body,
      link: this.link,
      isRead: this.read,
      createdAt: this.createdAt,
      updatedAt: this.lastChangedAt
    };
  }
}
