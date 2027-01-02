// Package models holds the SCIM tokens identity providers authenticate with and the record of the
// SCIM requests they made.
package models

import (
	"time"

	"github.com/google/uuid"
)

const day = 24 * time.Hour

// TokenRecord is a scim_tokens row.
type TokenRecord struct {
	ID                     string
	OrgID                  uuid.UUID
	Description            string
	TTLDays                int64
	ExpiryNotificationSent *bool
	CreatedAt              time.Time
	UpdatedAt              time.Time
}

// Token is what an identity provider authenticates SCIM requests to an org with. The bearer token
// itself is a JWT signed over this record's id; nothing secret is stored.
type Token struct {
	rec TokenRecord
}

// NewToken issues a token. A ttlDays of 0 never expires.
func NewToken(orgID uuid.UUID, description string, ttlDays int64, now time.Time) *Token {
	notified := false
	return &Token{rec: TokenRecord{
		ID: uuid.NewString(), OrgID: orgID, Description: description, TTLDays: ttlDays,
		ExpiryNotificationSent: &notified, CreatedAt: now, UpdatedAt: now,
	}}
}

// RestoreToken trusts stored data; only stores call it.
func RestoreToken(rec TokenRecord) *Token { return &Token{rec: rec} }

func (t *Token) ID() string           { return t.rec.ID }
func (t *Token) OrgID() uuid.UUID     { return t.rec.OrgID }
func (t *Token) Description() string  { return t.rec.Description }
func (t *Token) TTLDays() int64       { return t.rec.TTLDays }
func (t *Token) CreatedAt() time.Time { return t.rec.CreatedAt }
func (t *Token) Record() TokenRecord  { return t.rec }

// ExpiresAt is nil for a token that never expires.
func (t *Token) ExpiresAt() *time.Time {
	if t.rec.TTLDays <= 0 {
		return nil
	}
	expiresAt := t.rec.CreatedAt.Add(time.Duration(t.rec.TTLDays) * day)
	return &expiresAt
}

func (t *Token) IsExpiryNotified() bool {
	return t.rec.ExpiryNotificationSent != nil && *t.rec.ExpiryNotificationSent
}

func (t *Token) IsExpired(now time.Time) bool {
	expiresAt := t.ExpiresAt()
	return expiresAt != nil && now.After(*expiresAt)
}

// BelongsTo is false for another org's token, which reads as missing so its id can't be confirmed
// by probing.
func (t *Token) BelongsTo(orgID uuid.UUID) bool { return t.rec.OrgID == orgID }
