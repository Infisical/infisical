package models

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

const minBypassReasonLength = 10

// ParseBypassReason trims a break-glass reason and refuses one too short to explain anything.
func ParseBypassReason(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if len([]rune(trimmed)) < minBypassReasonLength {
		return "", errutil.BadRequest("A bypass reason of at least 10 characters is required to bypass approvals")
	}
	return trimmed, nil
}

// GrantRecord is a grant as stored.
type GrantRecord struct {
	ID                       string
	ProjectID                string
	RequestID                *string
	Type                     string
	Status                   GrantStatus
	Attributes               json.RawMessage
	GranteeUserID            *string
	GranteeMachineIdentityID *string
	IsBreakGlass             bool
	BypassReason             *string
	CreatedAt                *time.Time
	ExpiresAt                *time.Time
	RevokedAt                *time.Time
	RevokedByUserID          *string
	RevocationReason         *string
}

// Grant is the standing access an approved request issues to its requester, until it expires or is revoked.
type Grant struct {
	rec             GrantRecord
	persistedStatus *GrantStatus
}

// IssueGrant issues an active grant to the request's requester. bypassReason is set for a break-glass grant.
func IssueGrant(request *Request, attributes json.RawMessage, expiresAt *time.Time, bypassReason *string, now time.Time) *Grant {
	requestID := request.ID()
	requester := request.Requester()
	return &Grant{rec: GrantRecord{
		ID:                       uuid.NewString(),
		ProjectID:                request.ProjectID(),
		RequestID:                &requestID,
		Type:                     request.Type(),
		Status:                   GrantStatusActive,
		Attributes:               attributes,
		GranteeUserID:            requester.UserID,
		GranteeMachineIdentityID: requester.MachineIdentityID,
		IsBreakGlass:             bypassReason != nil,
		BypassReason:             bypassReason,
		CreatedAt:                &now,
		ExpiresAt:                expiresAt,
	}}
}

// RestoreGrant trusts stored data.
func RestoreGrant(rec GrantRecord) *Grant {
	status := rec.Status
	return &Grant{rec: rec, persistedStatus: &status}
}

func (g *Grant) Record() GrantRecord            { return g.rec }
func (g *Grant) ID() string                     { return g.rec.ID }
func (g *Grant) ProjectID() string              { return g.rec.ProjectID }
func (g *Grant) RequestID() *string             { return g.rec.RequestID }
func (g *Grant) Type() string                   { return g.rec.Type }
func (g *Grant) Status() GrantStatus            { return g.rec.Status }
func (g *Grant) Attributes() json.RawMessage    { return g.rec.Attributes }
func (g *Grant) ExpiresAt() *time.Time          { return g.rec.ExpiresAt }
func (g *Grant) PersistedStatus() *GrantStatus  { return g.persistedStatus }
func (g *Grant) IsOfType(grantType string) bool { return g.rec.Type == grantType }

// EffectiveStatus reports an active grant past its expiry as expired, before the sweep has marked it.
func (g *Grant) EffectiveStatus(now time.Time) GrantStatus {
	if g.rec.Status == GrantStatusActive && g.rec.ExpiresAt != nil && g.rec.ExpiresAt.Before(now) {
		return GrantStatusExpired
	}
	return g.rec.Status
}

func (g *Grant) IsActive(now time.Time) bool { return g.EffectiveStatus(now) == GrantStatusActive }

func (g *Grant) IsHeldBy(actorID string, isMachineIdentity bool) bool {
	if isMachineIdentity {
		return g.rec.GranteeMachineIdentityID != nil && *g.rec.GranteeMachineIdentityID == actorID
	}
	return g.rec.GranteeUserID != nil && *g.rec.GranteeUserID == actorID
}

// Revoke ends an active grant. by is nil when the system revokes it.
func (g *Grant) Revoke(by *string, reason *string, now time.Time) error {
	if g.rec.Status != GrantStatusActive {
		return errutil.BadRequest("Grant is not active")
	}
	g.rec.Status = GrantStatusRevoked
	g.rec.RevokedAt = &now
	g.rec.RevokedByUserID = by
	g.rec.RevocationReason = reason
	return nil
}

func (g *Grant) Expire() error {
	if g.rec.Status != GrantStatusActive {
		return errutil.BadRequest("Grant is not active")
	}
	g.rec.Status = GrantStatusExpired
	return nil
}
