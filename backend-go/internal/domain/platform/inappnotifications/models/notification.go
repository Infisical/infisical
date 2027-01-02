// Package models holds the in-app notification and its rules.
//
// A notification is a message in one user's inbox, optionally tied to one org. Who may see it, how
// long it is kept and what its columns can hold depend only on its own fields, so they live here.
// Spec: backend/src/domains/platform/in-app-notifications/ce/models/user-notification.ts.
package models

import (
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Type is the kind of event a notification reports. The value is stored in user_notifications.type.
type Type string

const (
	TypeAccessApprovalRequest            Type = "access-approval-request"
	TypeAccessApprovalRequestUpdated     Type = "access-approval-request-updated"
	TypeAccessPolicyBypassed             Type = "access-policy-bypassed"
	TypePamAccessPolicyBypassed          Type = "pam-access-policy-bypassed"
	TypeSecretChangeRequest              Type = "secret-change-request"
	TypeSecretChangePolicyBypassed       Type = "secret-change-policy-bypassed"
	TypeSecretRotationFailed             Type = "secret-rotation-failed"
	TypeSecretScanningSecretsDetected    Type = "secret-scanning-secrets-detected"
	TypeSecretScanningScanFailed         Type = "secret-scanning-scan-failed"
	TypeLoginFromNewDevice               Type = "login-from-new-device"
	TypeAdminSSOBypass                   Type = "admin-sso-bypass"
	TypeImportStarted                    Type = "import-started"
	TypeImportSuccessful                 Type = "import-successful"
	TypeImportFailed                     Type = "import-failed"
	TypeDirectProjectAccessIssuedToAdmin Type = "direct-project-access-issued-to-admin"
	TypePamFolderAdminAccessIssued       Type = "pam-folder-admin-access-issued"
	TypeProjectAccessRequest             Type = "project-access-request"
	TypeProjectInvitation                Type = "project-invitation"
	TypeSecretSyncFailed                 Type = "secret-sync-failed"
	TypePkiSyncFailed                    Type = "pki-sync-failed"
	TypeGatewayHealthAlert               Type = "gateway-health-alert"
	TypeRelayHealthAlert                 Type = "relay-health-alert"
	TypeApprovalRequired                 Type = "approval-required"
	TypeApprovedActionFailed             Type = "approved-action-failed"
	TypePkiAlertChannelFailed            Type = "pki-alert-channel-failed"
	TypeCredentialRotationFailed         Type = "credential-rotation-failed"
	TypeAuditLogMigrationRecommended     Type = "audit-log-migration-recommended"
	TypeNativeIntegrationDeprecated      Type = "native-integration-deprecated"
	TypeLegacyPkiDeprecated              Type = "legacy-pki-deprecated"
	TypeSignerRevokeRefused              Type = "signer-revoke-refused"
	TypeHoneyTokenTriggered              Type = "honey-token-triggered"
)

const (
	// The columns are varchar(255), which counts characters rather than bytes.
	maxTitleLength = 255
	maxLinkLength  = 255

	retentionMonths = 3
)

// Record is a notification as stored. Stores build it from a row and pass it to Restore.
// OrgID is nil when the notification shows in every org the user opens.
type Record struct {
	ID        uuid.UUID
	UserID    string
	OrgID     *string
	Type      Type
	Title     string
	Body      *string
	Link      *string
	IsRead    bool
	CreatedAt time.Time
	UpdatedAt time.Time
}

// Notification is one entry of a user's inbox.
type Notification struct {
	rec Record
}

// NewInput is what a sender provides. Empty OrgID, Body and Link mean "not set".
type NewInput struct {
	UserID string
	OrgID  string
	Type   Type
	Title  string
	Body   string
	Link   string
}

// New builds an unread notification, refusing a title or link the column cannot hold.
func New(in NewInput, now time.Time) (*Notification, error) { //nolint:gocritic // callers pass a struct literal; a pointer would let New alias their input
	if utf8.RuneCountInString(in.Title) > maxTitleLength {
		return nil, errutil.BadRequest("Notification title cannot be longer than %d characters", maxTitleLength)
	}
	if utf8.RuneCountInString(in.Link) > maxLinkLength {
		return nil, errutil.BadRequest("Notification link cannot be longer than %d characters", maxLinkLength)
	}
	return &Notification{rec: Record{
		ID: uuid.New(), UserID: in.UserID, OrgID: optional(in.OrgID), Type: in.Type, Title: in.Title,
		Body: optional(in.Body), Link: optional(in.Link), IsRead: false, CreatedAt: now, UpdatedAt: now,
	}}, nil
}

// Restore rebuilds a notification from stored data without validating it. Only stores call it.
func Restore(rec Record) *Notification { //nolint:gocritic // the model owns its copy of the record
	return &Notification{rec: rec}
}

// Record returns the notification as stores and handlers read it.
func (n *Notification) Record() Record { return n.rec }

func (n *Notification) ID() uuid.UUID        { return n.rec.ID }
func (n *Notification) IsRead() bool         { return n.rec.IsRead }
func (n *Notification) CreatedAt() time.Time { return n.rec.CreatedAt }

func optional(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

// RetentionCutoff is the creation time before which a notification is hidden from the inbox and pruned.
// It follows JavaScript's Date.setMonth, so a day the earlier month lacks rolls into the next month.
func RetentionCutoff(now time.Time) time.Time {
	return now.AddDate(0, -retentionMonths, 0)
}

func (n *Notification) BelongsTo(userID string) bool { return n.rec.UserID == userID }

// IsVisibleIn is the same rule as the store's visibility filter; change them together.
func (n *Notification) IsVisibleIn(orgID string) bool {
	return n.rec.OrgID == nil || *n.rec.OrgID == orgID
}

// IsVisibleTo reports whether the notification shows in the user's inbox for the org.
func (n *Notification) IsVisibleTo(userID, orgID string) bool {
	return n.BelongsTo(userID) && n.IsVisibleIn(orgID)
}

// IsExpired reports whether the notification was created before the retention cutoff.
func (n *Notification) IsExpired(cutoff time.Time) bool { return n.rec.CreatedAt.Before(cutoff) }

func (n *Notification) MarkAsRead(now time.Time) {
	n.rec.IsRead = true
	n.rec.UpdatedAt = now
}

func (n *Notification) MarkAsUnread(now time.Time) {
	n.rec.IsRead = false
	n.rec.UpdatedAt = now
}
