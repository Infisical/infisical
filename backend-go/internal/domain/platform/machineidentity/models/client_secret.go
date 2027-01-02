package models

import (
	"crypto/rand"
	"encoding/hex"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/crypto/password"
)

const clientSecretPrefixLength = 4

// MaxClientSecretTTLSeconds is ten years: the most a client secret's TTL counts
// for, so expiry arithmetic cannot overflow.
const MaxClientSecretTTLSeconds = 315_360_000

// ClientSecretRecord is the identity_ua_client_secrets row.
type ClientSecretRecord struct {
	ID              string
	UniversalAuthID string
	Description     string
	// Prefix is the first characters of the secret, to find its row at login
	// without hashing every secret of the client.
	Prefix     string
	Hash       string
	LastUsedAt *time.Time
	NumUses    int64
	// NumUsesLimit is 0 for unlimited.
	NumUsesLimit int64
	// TTL is seconds from creation; 0 never expires.
	TTL       int64
	Revoked   bool
	CreatedAt time.Time
	UpdatedAt time.Time
}

// ClientSecretRefusal is why a matching client secret may not log in.
// ReasonCode values are frozen: they reach the LOGIN_*_FAILED audit logs.
type ClientSecretRefusal struct{ ReasonCode, Message string }

// ClientSecret is one Universal Auth client secret. Only its hash is stored; the
// secret is shown once, when it is created.
type ClientSecret struct{ r ClientSecretRecord }

type GenerateClientSecretInput struct {
	UniversalAuthID string
	Description     string
	NumUsesLimit    int64
	TTLSeconds      int64
	SaltRounds      int
}

// GenerateClientSecret makes a new random secret and hashes it. The plain
// secret is returned once and never stored.
func GenerateClientSecret(in GenerateClientSecretInput, now time.Time) (cs *ClientSecret, secret string, err error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return nil, "", err
	}
	secret = hex.EncodeToString(raw)
	hash, err := password.Hash(secret, in.SaltRounds)
	if err != nil {
		return nil, "", err
	}
	return &ClientSecret{r: ClientSecretRecord{
		ID: uuid.NewString(), UniversalAuthID: in.UniversalAuthID, Description: in.Description,
		Prefix: ClientSecretPrefixOf(secret), Hash: hash, NumUsesLimit: in.NumUsesLimit, TTL: in.TTLSeconds,
		CreatedAt: now, UpdatedAt: now,
	}}, secret, nil
}

func RestoreClientSecret(r ClientSecretRecord) *ClientSecret { return &ClientSecret{r: r} }

func ClientSecretPrefixOf(secret string) string {
	if len(secret) <= clientSecretPrefixLength {
		return secret
	}
	return secret[:clientSecretPrefixLength]
}

func (c *ClientSecret) ID() string                 { return c.r.ID }
func (c *ClientSecret) UniversalAuthID() string    { return c.r.UniversalAuthID }
func (c *ClientSecret) IsRevoked() bool            { return c.r.Revoked }
func (c *ClientSecret) Record() ClientSecretRecord { return c.r }

// HasUsesLimit: unlimited secrets only count uses for display, so their count may be debounced.
func (c *ClientSecret) HasUsesLimit() bool { return c.r.NumUsesLimit > 0 }

// DisplayName is what the auth method change event and alerts call it.
func (c *ClientSecret) DisplayName() string {
	if c.r.Description != "" {
		return c.r.Description
	}
	return c.r.Prefix
}

func (c *ClientSecret) Matches(secret string) (bool, error) {
	return password.Compare(secret, c.r.Hash)
}

// LoginRefusal is nil while the secret may still log in. An expired or used up
// secret is revoked by the caller.
func (c *ClientSecret) LoginRefusal(now time.Time) *ClientSecretRefusal {
	if c.r.TTL > 0 && now.After(c.r.CreatedAt.Add(time.Duration(c.r.TTL)*time.Second)) {
		return &ClientSecretRefusal{ReasonCode: "client_secret_expired", Message: "Access denied due to expired client secret"}
	}
	if c.HasUsesLimit() && c.r.NumUses >= c.r.NumUsesLimit {
		return &ClientSecretRefusal{ReasonCode: "client_secret_usage_limit_reached", Message: "Access denied due to client secret usage limit reached"}
	}
	return nil
}

func (c *ClientSecret) Revoke() { c.r.Revoked = true }
