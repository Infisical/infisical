// Package models holds the PAM session and its recording chunks.
// Spec: backend/src/ee/services/pam-session, pam-session-recording.
//
// A session is one launch of a PAM account by a user or machine identity. It starts (through a
// gateway) or is active straight away, and ends when the gateway reports the end, the actor ends it,
// it expires, or someone terminates it. The account row may be deleted later; the session keeps the
// account's name and type so its history survives.
package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Status is where a session is in its lifecycle.
type Status string

const (
	StatusStarting   Status = "starting"
	StatusActive     Status = "active"
	StatusEnded      Status = "ended"
	StatusTerminated Status = "terminated"
)

// LiveStatuses are the statuses of a session that may still carry traffic.
var LiveStatuses = []Status{StatusActive, StatusStarting}

func (s Status) isLive() bool {
	switch s {
	case StatusActive, StatusStarting:
		return true
	case StatusEnded, StatusTerminated:
		return false
	default:
		return false
	}
}

// AccessMethod is how the actor reached the account.
type AccessMethod string

const (
	AccessMethodWeb AccessMethod = "web"
	AccessMethodCLI AccessMethod = "cli"
)

// DefaultDuration is how long a session lasts when the launch asks for no duration.
const DefaultDuration = time.Hour

// Record is a session as stored.
type Record struct {
	ID                     uuid.UUID
	ProjectID              string
	AccountID              *uuid.UUID
	AccountType            string
	AccountName            string
	ResourceName           *string
	FolderName             *string
	UserID                 *uuid.UUID
	IdentityID             *uuid.UUID
	ActorName              string
	ActorEmail             string
	ActorIP                string
	ActorUserAgent         string
	Status                 Status
	ExpiresAt              time.Time
	StartedAt              *time.Time
	EndedAt                *time.Time
	CreatedAt              time.Time
	UpdatedAt              time.Time
	AccessMethod           *string
	Reason                 *string
	GatewayID              *uuid.UUID
	SelectedHost           *string
	EncryptedSessionKey    []byte
	GatewayUploadTokenHash []byte
}

// Session is one launch of a PAM account.
type Session struct {
	rec Record
}

// Restore rebuilds a session from stored data without validating it. Only stores call it.
func Restore(rec Record) *Session { return &Session{rec: rec} }

// Record returns the session as stores and handlers read it.
func (s *Session) Record() Record { return s.rec }

func (s *Session) ID() uuid.UUID           { return s.rec.ID }
func (s *Session) ProjectID() string       { return s.rec.ProjectID }
func (s *Session) AccountID() *uuid.UUID   { return s.rec.AccountID }
func (s *Session) AccountType() string     { return s.rec.AccountType }
func (s *Session) GatewayID() *uuid.UUID   { return s.rec.GatewayID }
func (s *Session) SelectedHost() *string   { return s.rec.SelectedHost }
func (s *Session) Status() Status          { return s.rec.Status }
func (s *Session) ExpiresAt() time.Time    { return s.rec.ExpiresAt }
func (s *Session) EncryptedKey() []byte    { return s.rec.EncryptedSessionKey }
func (s *Session) UploadTokenHash() []byte { return s.rec.GatewayUploadTokenHash }

// IsLive reports whether the session may still carry traffic at now (isPamSessionLive).
func (s *Session) IsLive(now time.Time) bool {
	return s.rec.Status.isLive() && s.rec.ExpiresAt.After(now)
}

// IsFinished reports whether the session has reached a final status, whatever its expiry says.
// Playback uses it to tell a complete recording from one still being written.
func (s *Session) IsFinished() bool { return !s.rec.Status.isLive() }

// BelongsToProject reports whether the session is in projectID.
func (s *Session) BelongsToProject(projectID string) bool { return s.rec.ProjectID == projectID }

// IsOrphaned reports whether the session's account was deleted. Only a product admin may see it.
// Actor is who started the session: its machine identity when it has one, else its user.
func (s *Session) Actor() *Owner {
	if s.rec.IdentityID != nil {
		return &Owner{Kind: OwnerIdentity, ID: *s.rec.IdentityID}
	}
	if s.rec.UserID != nil {
		return &Owner{Kind: OwnerUser, ID: *s.rec.UserID}
	}
	return nil
}

// ActorContact is the email a gateway shows for the session's actor; identities carry only a name.
func (s *Session) ActorContact() string {
	if s.rec.ActorEmail != "" {
		return s.rec.ActorEmail
	}
	return s.rec.ActorName
}

func (s *Session) IsOrphaned() bool { return s.rec.AccountID == nil }

// IsOwnedBy reports whether the user or identity launched the session. Each session has exactly one
// of the two actor columns set, so a user never matches an identity's session.
func (s *Session) IsOwnedBy(kind OwnerKind, id uuid.UUID) bool {
	switch kind {
	case OwnerUser:
		return s.rec.UserID != nil && *s.rec.UserID == id
	case OwnerIdentity:
		return s.rec.IdentityID != nil && *s.rec.IdentityID == id
	default:
		return false
	}
}

// OwnerKind is which actor column a session owner is matched on.
type OwnerKind string

const (
	OwnerUser     OwnerKind = "user"
	OwnerIdentity OwnerKind = "identity"
)

// RunsThroughGateway reports whether a gateway proxies the session, which then owns its end.
func (s *Session) RunsThroughGateway() bool { return s.rec.GatewayID != nil }

// IsGatewayAllowed reports whether gatewayID may act for the session. A session with no gateway
// admits any gateway, as the TS checks do.
func (s *Session) IsGatewayAllowed(gatewayID uuid.UUID) bool {
	return s.rec.GatewayID == nil || *s.rec.GatewayID == gatewayID
}

// IsServedBy reports whether gatewayID is the gateway the session runs through.
func (s *Session) IsServedBy(gatewayID uuid.UUID) bool {
	return s.rec.GatewayID != nil && *s.rec.GatewayID == gatewayID
}

// AssertLive refuses a session that may no longer carry traffic.
func (s *Session) AssertLive(now time.Time) error {
	if !s.IsLive(now) {
		return errutil.BadRequest("Session is not active")
	}
	return nil
}

// RemainingSeconds is how long the session has left, at least one second so a lease handed to the
// gateway is never zero (pamSessionRemainingSeconds).
func (s *Session) RemainingSeconds(now time.Time) int64 {
	remaining := s.rec.ExpiresAt.Sub(now).Milliseconds()
	return max(1, floorDiv(remaining, 1000))
}

func floorDiv(a, b int64) int64 {
	q := a / b
	if a%b != 0 && (a < 0) != (b < 0) {
		q--
	}
	return q
}

// Owner is the user or machine identity a session belongs to.
type Owner struct {
	Kind OwnerKind
	ID   uuid.UUID
}

// NewInput is what launching a session needs.
type NewInput struct {
	ProjectID      string
	AccountID      uuid.UUID
	AccountType    string
	AccountName    string
	FolderName     *string
	Owner          Owner
	ActorName      string
	ActorEmail     string
	ActorIP        string
	ActorUserAgent string
	AccessMethod   AccessMethod
	ExpiresAt      time.Time
	Reason         *string
	GatewayID      *uuid.UUID
	SelectedHost   *string
}

// NewGatewaySession returns a session that waits in Starting until the gateway connects.
func NewGatewaySession(in NewInput) *Session {
	s := newSession(in)
	s.rec.Status = StatusStarting
	return s
}

// NewDirectSession returns a session the platform serves itself, so it is active at once.
func NewDirectSession(in NewInput, now time.Time) *Session {
	s := newSession(in)
	s.rec.Status = StatusActive
	s.rec.StartedAt = &now
	return s
}

func newSession(in NewInput) *Session {
	method := string(in.AccessMethod)
	accountID := in.AccountID
	rec := Record{
		ID: uuid.New(), ProjectID: in.ProjectID, AccountID: &accountID, AccountType: in.AccountType,
		AccountName: in.AccountName, FolderName: in.FolderName, ActorName: in.ActorName,
		ActorEmail: in.ActorEmail, ActorIP: in.ActorIP, ActorUserAgent: in.ActorUserAgent,
		ExpiresAt: in.ExpiresAt, AccessMethod: &method, Reason: in.Reason, GatewayID: in.GatewayID,
		SelectedHost: in.SelectedHost,
	}
	ownerID := in.Owner.ID
	switch in.Owner.Kind {
	case OwnerUser:
		rec.UserID = &ownerID
	case OwnerIdentity:
		rec.IdentityID = &ownerID
	}
	return &Session{rec: rec}
}

// Listed is a session with the names the list and detail views show beside it.
type Listed struct {
	Session           *Session
	FolderID          *uuid.UUID
	GatewayName       *string
	GatewayIdentityID *uuid.UUID
}
