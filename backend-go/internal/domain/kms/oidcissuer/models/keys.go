// Package models holds the rules of an organization's OIDC issuer: which of its keys signs, when the
// keys rotate, and the shape of the tokens and JWKs it publishes.
//
// The issuer has no table of its own. Its keys are reserved KMS keys of the organization, told apart
// from the organization's other reserved keys by their name prefix.
package models

import (
	"strings"
	"time"

	"github.com/google/uuid"
)

const (
	KeyNamePrefix    = "oidc-issuer-"
	SigningAlgorithm = "RS256"

	keySigningPeriod = 24 * time.Hour
	maxKeys          = 3

	DefaultTokenTTL = 5 * time.Minute
	MaxTokenTTL     = time.Hour
)

// Key is one of the issuer's signing keys.
type Key struct {
	ID        uuid.UUID
	Name      string
	CreatedAt time.Time
}

// IssuerKeys keeps the keys that belong to the issuer, in the order given (oldest first).
func IssuerKeys(keys []Key) []Key {
	issuer := make([]Key, 0, len(keys))
	for _, key := range keys {
		if strings.HasPrefix(key.Name, KeyNamePrefix) {
			issuer = append(issuer, key)
		}
	}
	return issuer
}

// SigningKey picks the key that signs. Keys are oldest first: previous, current, next. The next key
// is published a full signing period before it takes over, so a provider that cached the JWKS
// already has it. An issuer with fewer than two keys cannot sign yet.
func SigningKey(keys []Key) (Key, bool) {
	if len(keys) < 2 {
		return Key{}, false
	}
	return keys[len(keys)-2], true
}

// RotationPlan is what a rotation must do to the issuer's keys.
type RotationPlan struct {
	KeysToCreate int
	KeysToDelete []uuid.UUID
}

// PlanRotation decides the rotation for keys ordered oldest first.
func PlanRotation(keys []Key, now time.Time) RotationPlan {
	if len(keys) < 2 {
		return RotationPlan{KeysToCreate: 2 - len(keys)}
	}
	if now.Sub(keys[len(keys)-1].CreatedAt) < keySigningPeriod {
		return RotationPlan{}
	}
	plan := RotationPlan{KeysToCreate: 1}
	for _, key := range keys[:max(len(keys)+1-maxKeys, 0)] {
		plan.KeysToDelete = append(plan.KeysToDelete, key.ID)
	}
	return plan
}

// TokenTTL is the lifetime of a token asked to live for requested; nil asks for the default.
func TokenTTL(requested *time.Duration) time.Duration {
	if requested == nil {
		return DefaultTokenTTL
	}
	return min(*requested, MaxTokenTTL)
}

// IssuerURL is the organization's issuer. Customers paste it into their providers, so it never changes.
func IssuerURL(siteURL string, orgID uuid.UUID) string {
	return siteURL + "/api/v1/oidc-issuer/organizations/" + orgID.String()
}

// AppConnectionSubject is the token subject for an app connection. Customers copy it into their
// provider, so its shape never changes.
func AppConnectionSubject(connectionID string) string { return "app-connection:" + connectionID }
