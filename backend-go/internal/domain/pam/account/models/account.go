// Package models holds PAM accounts: a named credential on a target system, typed by its template.
// Connection details and credentials are stored encrypted with the project data key; this package only
// sees their decrypted JSON.
package models

import (
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/accounttype"
)

// Record is an account row as stored; stores build accounts from it with Restore.
type Record struct {
	ID                         uuid.UUID
	ProjectID                  string
	FolderID                   *uuid.UUID
	TemplateID                 uuid.UUID
	Name                       string
	Description                *string
	EncryptedConnectionDetails []byte
	EncryptedCredentials       []byte
	GatewayID                  *uuid.UUID
	GatewayPoolID              *uuid.UUID
	RecordingConnectionID      *uuid.UUID
	SettingsOverrides          json.RawMessage
	CredentialConfigured       bool
	RotationAccountID          *uuid.UUID
	HeartbeatStatus            *string
	EncryptedInternalMetadata  []byte
	LastHeartbeatAt            *time.Time
	LastHeartbeatHealthyAt     *time.Time
	NextHeartbeatAt            *time.Time
	EncryptedHeartbeatMessage  []byte
	LastRotatedAt              *time.Time
	RotationStatus             *string
	EncryptedRotationMessage   []byte
	DiscoveryFingerprint       *string
	CreatedAt                  time.Time
	UpdatedAt                  time.Time
}

// Account is a PAM account.
type Account struct{ r Record }

func Restore(r *Record) *Account { return &Account{r: *r} }

// NewInput is a new account with its secrets already encrypted.
type NewInput struct {
	ProjectID                  string
	FolderID                   *uuid.UUID
	TemplateID                 uuid.UUID
	Name                       string
	Description                *string
	EncryptedConnectionDetails []byte
	EncryptedCredentials       []byte
	GatewayID                  *uuid.UUID
	GatewayPoolID              *uuid.UUID
	RecordingConnectionID      *uuid.UUID
	SettingsOverrides          json.RawMessage
	CredentialConfigured       bool
}

const maxNameLength = 255

func New(in *NewInput) (*Account, error) {
	switch {
	case in.ProjectID == "":
		return nil, errors.New("account needs a project")
	case in.Name == "" || len(in.Name) > maxNameLength:
		return nil, fmt.Errorf("account name must be 1 to %d characters", maxNameLength)
	case len(in.EncryptedConnectionDetails) == 0 || len(in.EncryptedCredentials) == 0:
		return nil, errors.New("account secrets must be encrypted before it is created")
	}
	return &Account{r: Record{
		ID: uuid.New(), ProjectID: in.ProjectID, FolderID: in.FolderID, TemplateID: in.TemplateID, Name: in.Name,
		Description: in.Description, EncryptedConnectionDetails: in.EncryptedConnectionDetails,
		EncryptedCredentials: in.EncryptedCredentials, GatewayID: in.GatewayID, GatewayPoolID: in.GatewayPoolID,
		RecordingConnectionID: in.RecordingConnectionID, SettingsOverrides: in.SettingsOverrides,
		CredentialConfigured: in.CredentialConfigured,
	}}, nil
}

func (a *Account) Record() Record                     { return a.r }
func (a *Account) ID() uuid.UUID                      { return a.r.ID }
func (a *Account) ProjectID() string                  { return a.r.ProjectID }
func (a *Account) FolderID() *uuid.UUID               { return a.r.FolderID }
func (a *Account) Name() string                       { return a.r.Name }
func (a *Account) BelongsTo(projectID string) bool    { return a.r.ProjectID == projectID }
func (a *Account) EncryptedConnectionDetails() []byte { return a.r.EncryptedConnectionDetails }
func (a *Account) EncryptedCredentials() []byte       { return a.r.EncryptedCredentials }
func (a *Account) EncryptedInternalMetadata() []byte  { return a.r.EncryptedInternalMetadata }

// HeartbeatState is the outcome of the account's credential health checks.
type HeartbeatState struct {
	Status                    *string
	LastCheckedAt             *time.Time
	LastHealthyAt             *time.Time
	NextCheckAt               *time.Time
	EncryptedLastCheckMessage []byte
}

func (a *Account) Heartbeat() HeartbeatState {
	return HeartbeatState{Status: a.r.HeartbeatStatus, LastCheckedAt: a.r.LastHeartbeatAt,
		LastHealthyAt: a.r.LastHeartbeatHealthyAt, NextCheckAt: a.r.NextHeartbeatAt,
		EncryptedLastCheckMessage: a.r.EncryptedHeartbeatMessage}
}

// RotationState is the outcome of the account's last credential rotation.
type RotationState struct {
	AccountID                *uuid.UUID
	LastRotatedAt            *time.Time
	Status                   *string
	EncryptedLastRotationMsg []byte
}

const RotationStatusFailed = "failed"

func (a *Account) Rotation() RotationState {
	return RotationState{AccountID: a.r.RotationAccountID, LastRotatedAt: a.r.LastRotatedAt, Status: a.r.RotationStatus,
		EncryptedLastRotationMsg: a.r.EncryptedRotationMessage}
}

// RotatesItself is whether the account is its own rotation account.
func (a *Account) RotatesItself() bool {
	return a.r.RotationAccountID != nil && *a.r.RotationAccountID == a.r.ID
}

func (a *Account) DiscoveryFingerprint() *string { return a.r.DiscoveryFingerprint }

// NotFoundMessage is the 404 every account lookup sends.
func NotFoundMessage(id uuid.UUID) string { return fmt.Sprintf("Account with ID '%s' not found", id) }

// Template is what an account inherits from its template.
type Template struct {
	Type                  accounttype.Type
	Name                  string
	Policies              json.RawMessage
	Settings              json.RawMessage
	GatewayID             *uuid.UUID
	GatewayPoolID         *uuid.UUID
	RecordingConnectionID *uuid.UUID
}

// Detail is an account with the template and folder facts its reads show.
type Detail struct {
	Account    *Account
	Template   Template
	FolderName *string
	// IsStale is whether the discovery source's latest scan no longer found the account.
	IsStale bool
}

// AccessibilityIssue is a reason an account cannot launch a session.
type AccessibilityIssue string

const (
	IssueNoGateway         AccessibilityIssue = "no-gateway"
	IssueNoRecordingConfig AccessibilityIssue = "no-recording-config"
	IssueNoCredential      AccessibilityIssue = "no-credential"
	IssueNoApprovalConfig  AccessibilityIssue = "no-approval-config"
)

var recordingSettingsKeys = map[string]string{
	"aws-s3":     "recordingS3Config",
	"azure-blob": "recordingAzureBlobConfig",
}

// AccessibilityIssues ports getAccountAccessibilityIssues; the approval issue depends on the caller and is
// added by the listing.
func (d *Detail) AccessibilityIssues() []AccessibilityIssue {
	issues := []AccessibilityIssue{}
	a, t := d.Account.r, d.Template
	if t.Type.RequiresGateway() && a.GatewayID == nil && a.GatewayPoolID == nil && t.GatewayID == nil && t.GatewayPoolID == nil {
		issues = append(issues, IssueNoGateway)
	}
	if t.Type.RequiresRecording() && !d.hasRecordingConfig() {
		issues = append(issues, IssueNoRecordingConfig)
	}
	if t.Type.RequiresCredential() && !a.CredentialConfigured {
		issues = append(issues, IssueNoCredential)
	}
	return issues
}

func (d *Detail) hasRecordingConfig() bool {
	a, t := d.Account.r, d.Template
	if a.RecordingConnectionID == nil && t.RecordingConnectionID == nil {
		return false
	}
	settings := jsonObject(t.Settings)
	var backend string
	if err := json.Unmarshal(settings["recordingStorageBackend"], &backend); err != nil {
		return false
	}
	key, external := recordingSettingsKeys[backend]
	if !external {
		return false
	}
	return present(jsonObject(a.SettingsOverrides)[key]) || present(settings[key])
}

// jsonObject reads a stored jsonb object; anything else (null, absent) has no keys.
func jsonObject(raw []byte) map[string]json.RawMessage {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err != nil {
		return nil
	}
	return obj
}

func present(raw json.RawMessage) bool { return len(raw) > 0 && string(raw) != "null" }

// RotationReady is whether a rotation can run: a rotatable type with a rotation account, and a stored credential
// when the account rotates itself.
func (d *Detail) RotationReady() bool {
	if !d.Template.Type.Rotatable() || d.Account.r.RotationAccountID == nil {
		return false
	}
	return !d.Account.RotatesItself() || d.Account.r.CredentialConfigured
}

// BareAccountName strips a DOMAIN\\ prefix or an @domain suffix from a login name.
func BareAccountName(username string) string {
	if i := strings.LastIndex(username, "\\"); i >= 0 {
		return username[i+1:]
	}
	if before, _, found := strings.Cut(username, "@"); found {
		return before
	}
	return username
}

// IdentityKey names the login an account authenticates as on its resource, so two accounts for one login compare
// equal. It is empty for a type that cannot rotate or when the connection lacks the fields that identify it.
func IdentityKey(t accounttype.Type, conn map[string]any, username string) string {
	user := strings.ToLower(BareAccountName(username))
	field := func(k string) string {
		v, _ := conn[k].(string)
		return strings.ToLower(v)
	}
	switch {
	case t == accounttype.WindowsAd:
		if d := field("domain"); d != "" {
			return "ad|" + d + "|" + user
		}
	case t == accounttype.Windows:
		if h := field("host"); h != "" {
			return "win|" + h + "|" + user
		}
	case t.SQLRotatable():
		host := field("host")
		if host == "" {
			return ""
		}
		port := jsString(conn["port"])
		if t == accounttype.OracleDB {
			if svc := field("database"); svc != "" {
				return "sql|" + host + "|" + port + "|" + svc + "|" + user
			}
			return ""
		}
		return "sql|" + host + "|" + port + "|" + user
	}
	return ""
}

// jsString formats a decoded JSON value the way JavaScript's String() does.
func jsString(v any) string {
	switch x := v.(type) {
	case nil:
		return "undefined"
	case string:
		return x
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case bool:
		return strconv.FormatBool(x)
	default:
		b, _ := json.Marshal(x)
		return string(b)
	}
}
