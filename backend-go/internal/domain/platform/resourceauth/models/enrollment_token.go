package models

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"time"

	"github.com/google/uuid"
)

// EnrollmentTokenTTL is how long a minted token may be presented.
const EnrollmentTokenTTL = time.Hour

// EnrollmentTokenRecord is the stored form: only the sha256 of the secret is kept.
type EnrollmentTokenRecord struct {
	ID        string
	OrgID     string
	BindingID string
	TokenHash string
	TTL       int
	ExpiresAt time.Time
	CreatedAt time.Time
	UpdatedAt time.Time
}

// EnrollmentToken is a single-use secret a resource presents once to enroll.
type EnrollmentToken struct {
	rec EnrollmentTokenRecord
}

// IssueEnrollmentToken creates a token for a binding and returns it with the
// plain secret, which is shown once and never stored.
func IssueEnrollmentToken(orgID, bindingID string, resourceType ResourceType, now time.Time) (*EnrollmentToken, string, error) {
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return nil, "", fmt.Errorf("generate enrollment token: %w", err)
	}
	plain := resourceType.enrollmentTokenPrefix() + base64.RawURLEncoding.EncodeToString(secret)
	return &EnrollmentToken{rec: EnrollmentTokenRecord{
		ID: uuid.NewString(), OrgID: orgID, BindingID: bindingID, TokenHash: HashEnrollmentToken(plain),
		TTL: int(EnrollmentTokenTTL.Seconds()), ExpiresAt: now.Add(EnrollmentTokenTTL), CreatedAt: now, UpdatedAt: now,
	}}, plain, nil
}

func RestoreEnrollmentToken(rec *EnrollmentTokenRecord) *EnrollmentToken {
	return &EnrollmentToken{rec: *rec}
}

// HashEnrollmentToken is the lookup key of a presented token.
func HashEnrollmentToken(plain string) string {
	sum := sha256.Sum256([]byte(plain))
	return hex.EncodeToString(sum[:])
}

func (t *EnrollmentToken) Record() EnrollmentTokenRecord { return t.rec }
func (t *EnrollmentToken) ID() string                    { return t.rec.ID }
func (t *EnrollmentToken) OrgID() string                 { return t.rec.OrgID }
func (t *EnrollmentToken) BindingID() string             { return t.rec.BindingID }

func (t *EnrollmentToken) IsExpired(now time.Time) bool { return t.rec.ExpiresAt.Before(now) }
