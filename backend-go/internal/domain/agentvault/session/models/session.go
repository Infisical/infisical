// Package models holds Agent Vault sessions: one actor's access to a project's services and skills until it
// expires or is revoked. Spec: backend/src/ee/services/agent-vault-session/agent-vault-session-fns.ts.
package models

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"time"

	"github.com/google/uuid"
)

// TokenPrefix starts every session token, so it can be told apart from other Infisical tokens.
const TokenPrefix = "agv_"

// HashToken is the only form of a session token the database holds.
func HashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// Source is how a session was started.
type Source string

const (
	SourceToken Source = "token"
	SourceApp   Source = "app"
)

// Status is what a session can do now.
type Status string

const (
	StatusActive  Status = "active"
	StatusRevoked Status = "revoked"
	StatusExpired Status = "expired"
)

// Record is a session row as stored.
type Record struct {
	ID                  uuid.UUID
	ProjectID           string
	UserID              *uuid.UUID
	IdentityID          *uuid.UUID
	ActorType           *string
	ActorName           string
	ActorEmail          *string
	OnBehalfOfUserID    *uuid.UUID
	OnBehalfOfUserName  *string
	OnBehalfOfUserEmail *string
	Label               *string
	Source              Source
	OauthTokenSessionID *uuid.UUID
	OauthClientID       *string
	OauthClientName     *string
	ExpiresAt           *time.Time
	RevokedAt           *time.Time
	CreatedAt           time.Time
}

type Session struct{ r Record }

// RestoreSession trusts stored data; only stores call it.
func RestoreSession(r Record) *Session { return &Session{r: r} }

func (s *Session) Record() Record                  { return s.r }
func (s *Session) ID() uuid.UUID                   { return s.r.ID }
func (s *Session) ProjectID() string               { return s.r.ProjectID }
func (s *Session) UserID() *uuid.UUID              { return s.r.UserID }
func (s *Session) IdentityID() *uuid.UUID          { return s.r.IdentityID }
func (s *Session) ActorName() string               { return s.r.ActorName }
func (s *Session) ActorEmail() *string             { return s.r.ActorEmail }
func (s *Session) OnBehalfOfUserID() *uuid.UUID    { return s.r.OnBehalfOfUserID }
func (s *Session) Label() *string                  { return s.r.Label }
func (s *Session) Source() Source                  { return s.r.Source }
func (s *Session) OauthTokenSessionID() *uuid.UUID { return s.r.OauthTokenSessionID }
func (s *Session) ExpiresAt() *time.Time           { return s.r.ExpiresAt }
func (s *Session) RevokedAt() *time.Time           { return s.r.RevokedAt }
func (s *Session) CreatedAt() time.Time            { return s.r.CreatedAt }

// IsEndedAppSession is an MCP session whose app sign-in was deleted.
func (s *Session) IsEndedAppSession() bool {
	return s.r.Source == SourceApp && s.r.OauthTokenSessionID == nil
}

// IsOrphaned reads as revoked without a revokedAt: the actor columns are SET NULL when the owner is deleted,
// an on-behalf-of session keeps its user's name once that user is deleted, and an MCP session loses its sign-in.
func (s *Session) IsOrphaned() bool {
	return (s.r.UserID == nil && s.r.IdentityID == nil) ||
		(s.r.OnBehalfOfUserName != nil && s.r.OnBehalfOfUserID == nil) ||
		s.IsEndedAppSession()
}

func (s *Session) Status(now time.Time) Status {
	if s.r.RevokedAt != nil || s.IsOrphaned() {
		return StatusRevoked
	}
	if s.r.ExpiresAt != nil && !s.r.ExpiresAt.After(now) {
		return StatusExpired
	}
	return StatusActive
}

// AppSignIn is what ends with an MCP session's revocation: the managed gateway's cached session and the
// app's sign-in. Nil for a session minted with a token.
func (s *Session) AppSignIn() *AppSignIn {
	if s.r.Source != SourceApp {
		return nil
	}
	in := &AppSignIn{SessionID: s.r.ID}
	if s.r.OauthTokenSessionID != nil && s.r.UserID != nil {
		in.TokenSessionID, in.UserID = s.r.OauthTokenSessionID.String(), s.r.UserID.String()
	}
	return in
}

type AppSignIn struct {
	SessionID uuid.UUID
	// TokenSessionID and UserID name the auth_token_sessions row, empty when it is already gone.
	TokenSessionID string
	UserID         string
}

// Client is the app an MCP session was signed in from.
func (s *Session) Client() *McpApp {
	if s.r.Source != SourceApp || s.r.OauthClientID == nil {
		return nil
	}
	name := *s.r.OauthClientID
	if s.r.OauthClientName != nil {
		name = *s.r.OauthClientName
	}
	app := NewMcpApp(*s.r.OauthClientID, name)
	return &app
}

const (
	bearerPrefix   = "Bearer "
	tokenMaxLength = 128
)

// ParseBearerToken reads a session token from an Authorization header, false when the header does not carry one.
func ParseBearerToken(header string) (string, bool) {
	if len(header) > len(bearerPrefix)+tokenMaxLength || !strings.HasPrefix(header, bearerPrefix) {
		return "", false
	}
	token := strings.TrimSpace(header[len(bearerPrefix):])
	if len(token) < len(TokenPrefix)+1 || len(token) > tokenMaxLength || !strings.HasPrefix(token, TokenPrefix) {
		return "", false
	}
	return token, true
}
