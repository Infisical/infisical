package store

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/instanceconfig/models"
)

// The key, TTL and value are shared with pods of the TypeScript backend during a rolling deploy:
// the full row as Node serializes it, ciphertext as Buffer JSON. Do not narrow or rename any of it.
const (
	cacheKey = "infisical-admin-cfg"
	cacheTTL = 60 * time.Second
)

// KeyValue is the part of the key store the cache needs.
type KeyValue interface {
	GetItem(ctx context.Context, key string) (string, error)
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
	SetItemWithExpiryNX(ctx context.Context, key string, expiry time.Duration, value string) (bool, error)
	DeleteItem(ctx context.Context, key string) (int64, error)
}

type keyStoreCache struct {
	kv KeyValue
}

// NewCache returns the Cache backed by the key store.
func NewCache(kv KeyValue) Cache { return &keyStoreCache{kv: kv} }

// nodeBuffer is a byte column as Node's Buffer.toJSON writes it: {"type":"Buffer","data":[1,2,3]}.
type nodeBuffer []byte

func (b nodeBuffer) MarshalJSON() ([]byte, error) {
	if b == nil {
		return []byte("null"), nil
	}
	data := make([]int, len(b))
	for i, v := range b {
		data[i] = int(v)
	}
	return json.Marshal(struct {
		Type string `json:"type"`
		Data []int  `json:"data"`
	}{Type: "Buffer", Data: data})
}

func (b *nodeBuffer) UnmarshalJSON(raw []byte) error {
	var buf *struct {
		Data []int `json:"data"`
	}
	if err := json.Unmarshal(raw, &buf); err != nil {
		return err
	}
	if buf == nil {
		*b = nil
		return nil
	}
	out := make([]byte, len(buf.Data))
	for i, v := range buf.Data {
		out[i] = byte(v)
	}
	*b = out
	return nil
}

// jsTime is a timestamp as JavaScript's Date.toJSON writes it: UTC with milliseconds.
type jsTime time.Time

func (t jsTime) MarshalJSON() ([]byte, error) {
	return json.Marshal(time.Time(t).UTC().Format("2006-01-02T15:04:05.000Z"))
}

func (t *jsTime) UnmarshalJSON(raw []byte) error {
	var parsed time.Time
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return err
	}
	*t = jsTime(parsed)
	return nil
}

type cachedConfig struct {
	ID                      uuid.UUID `json:"id"`
	InstanceID              uuid.UUID `json:"instanceId"`
	Initialized             *bool     `json:"initialized"`
	AllowSignUp             *bool     `json:"allowSignUp"`
	AllowedSignUpDomain     *string   `json:"allowedSignUpDomain"`
	TrustLdapEmails         *bool     `json:"trustLdapEmails"`
	DefaultAuthOrgID        *string   `json:"defaultAuthOrgId"`
	EnabledLoginMethods     []string  `json:"enabledLoginMethods"`
	AuthConsentContent      *string   `json:"authConsentContent"`
	PageFrameContent        *string   `json:"pageFrameContent"`
	AdminIdentityIDs        []string  `json:"adminIdentityIds"`
	FipsEnabled             bool      `json:"fipsEnabled"`
	OnboardingCompleted     bool      `json:"onboardingCompleted"`
	AllowedStorageHostnames []string  `json:"allowedStorageHostnames"`
	SlackCommandsEnabled    bool      `json:"slackCommandsEnabled"`
	CreatedAt               jsTime    `json:"createdAt"`
	UpdatedAt               jsTime    `json:"updatedAt"`

	EncryptedSlackClientID                   nodeBuffer `json:"encryptedSlackClientId"`
	EncryptedSlackClientSecret               nodeBuffer `json:"encryptedSlackClientSecret"`
	EncryptedSlackSigningSecret              nodeBuffer `json:"encryptedSlackSigningSecret"`
	EncryptedMicrosoftTeamsAppID             nodeBuffer `json:"encryptedMicrosoftTeamsAppId"`
	EncryptedMicrosoftTeamsClientSecret      nodeBuffer `json:"encryptedMicrosoftTeamsClientSecret"`
	EncryptedMicrosoftTeamsBotID             nodeBuffer `json:"encryptedMicrosoftTeamsBotId"`
	EncryptedGitHubAppConnectionClientID     nodeBuffer `json:"encryptedGitHubAppConnectionClientId"`
	EncryptedGitHubAppConnectionClientSecret nodeBuffer `json:"encryptedGitHubAppConnectionClientSecret"`
	EncryptedGitHubAppConnectionSlug         nodeBuffer `json:"encryptedGitHubAppConnectionSlug"`
	EncryptedGitHubAppConnectionID           nodeBuffer `json:"encryptedGitHubAppConnectionId"`
	EncryptedGitHubAppConnectionPrivateKey   nodeBuffer `json:"encryptedGitHubAppConnectionPrivateKey"`
	EncryptedEnvOverrides                    nodeBuffer `json:"encryptedEnvOverrides"`

	DefaultAuthOrgSlug         *string `json:"defaultAuthOrgSlug"`
	DefaultAuthOrgAuthEnforced *bool   `json:"defaultAuthOrgAuthEnforced"`
	DefaultAuthOrgAuthMethod   *string `json:"defaultAuthOrgAuthMethod"`
}

func encodeCached(config *models.InstanceConfig) (string, error) {
	r := config.Record()
	raw, err := json.Marshal(cachedConfig{
		ID: r.ID, InstanceID: r.InstanceID, Initialized: r.Initialized, AllowSignUp: r.AllowSignUp,
		AllowedSignUpDomain: r.AllowedSignUpDomain, TrustLdapEmails: r.TrustLdapEmails,
		DefaultAuthOrgID: r.DefaultAuthOrgID, EnabledLoginMethods: r.EnabledLoginMethods,
		AuthConsentContent: r.AuthConsentContent, PageFrameContent: r.PageFrameContent,
		AdminIdentityIDs: r.AdminIdentityIDs, FipsEnabled: r.FipsEnabled, OnboardingCompleted: r.OnboardingCompleted,
		AllowedStorageHostnames: r.AllowedStorageHostnames, SlackCommandsEnabled: r.SlackCommandsEnabled,
		CreatedAt: jsTime(r.CreatedAt), UpdatedAt: jsTime(r.UpdatedAt),
		EncryptedSlackClientID:                   r.EncryptedSlackClientID,
		EncryptedSlackClientSecret:               r.EncryptedSlackClientSecret,
		EncryptedSlackSigningSecret:              r.EncryptedSlackSigningSecret,
		EncryptedMicrosoftTeamsAppID:             r.EncryptedMicrosoftTeamsAppID,
		EncryptedMicrosoftTeamsClientSecret:      r.EncryptedMicrosoftTeamsClientSecret,
		EncryptedMicrosoftTeamsBotID:             r.EncryptedMicrosoftTeamsBotID,
		EncryptedGitHubAppConnectionClientID:     r.EncryptedGitHubAppConnectionClientID,
		EncryptedGitHubAppConnectionClientSecret: r.EncryptedGitHubAppConnectionClientSecret,
		EncryptedGitHubAppConnectionSlug:         r.EncryptedGitHubAppConnectionSlug,
		EncryptedGitHubAppConnectionID:           r.EncryptedGitHubAppConnectionID,
		EncryptedGitHubAppConnectionPrivateKey:   r.EncryptedGitHubAppConnectionPrivateKey,
		EncryptedEnvOverrides:                    r.EncryptedEnvOverrides,
		DefaultAuthOrgSlug:                       r.DefaultAuthOrgSlug,
		DefaultAuthOrgAuthEnforced:               r.DefaultAuthOrgAuthEnforced,
		DefaultAuthOrgAuthMethod:                 r.DefaultAuthOrgAuthMethod,
	})
	return string(raw), err
}

func decodeCached(raw string) (*models.InstanceConfig, error) {
	var c cachedConfig
	if err := json.Unmarshal([]byte(raw), &c); err != nil {
		return nil, err
	}
	return models.Restore(models.Record{
		ID: c.ID, InstanceID: c.InstanceID, Initialized: c.Initialized, AllowSignUp: c.AllowSignUp,
		AllowedSignUpDomain: c.AllowedSignUpDomain, TrustLdapEmails: c.TrustLdapEmails,
		DefaultAuthOrgID: c.DefaultAuthOrgID, EnabledLoginMethods: c.EnabledLoginMethods,
		AuthConsentContent: c.AuthConsentContent, PageFrameContent: c.PageFrameContent,
		AdminIdentityIDs: c.AdminIdentityIDs, FipsEnabled: c.FipsEnabled, OnboardingCompleted: c.OnboardingCompleted,
		AllowedStorageHostnames: c.AllowedStorageHostnames, SlackCommandsEnabled: c.SlackCommandsEnabled,
		CreatedAt: time.Time(c.CreatedAt), UpdatedAt: time.Time(c.UpdatedAt),
		EncryptedSlackClientID:                   c.EncryptedSlackClientID,
		EncryptedSlackClientSecret:               c.EncryptedSlackClientSecret,
		EncryptedSlackSigningSecret:              c.EncryptedSlackSigningSecret,
		EncryptedMicrosoftTeamsAppID:             c.EncryptedMicrosoftTeamsAppID,
		EncryptedMicrosoftTeamsClientSecret:      c.EncryptedMicrosoftTeamsClientSecret,
		EncryptedMicrosoftTeamsBotID:             c.EncryptedMicrosoftTeamsBotID,
		EncryptedGitHubAppConnectionClientID:     c.EncryptedGitHubAppConnectionClientID,
		EncryptedGitHubAppConnectionClientSecret: c.EncryptedGitHubAppConnectionClientSecret,
		EncryptedGitHubAppConnectionSlug:         c.EncryptedGitHubAppConnectionSlug,
		EncryptedGitHubAppConnectionID:           c.EncryptedGitHubAppConnectionID,
		EncryptedGitHubAppConnectionPrivateKey:   c.EncryptedGitHubAppConnectionPrivateKey,
		EncryptedEnvOverrides:                    c.EncryptedEnvOverrides,
		DefaultAuthOrgSlug:                       c.DefaultAuthOrgSlug,
		DefaultAuthOrgAuthEnforced:               c.DefaultAuthOrgAuthEnforced,
		DefaultAuthOrgAuthMethod:                 c.DefaultAuthOrgAuthMethod,
	}), nil
}

func (c *keyStoreCache) Get(ctx context.Context) (*models.InstanceConfig, error) {
	raw, err := c.kv.GetItem(ctx, cacheKey)
	if err != nil {
		return nil, fmt.Errorf("read shared instance config: %w", err)
	}
	if raw == "" {
		return nil, nil //nolint:nilnil // no shared copy is not an error
	}
	return decodeCached(raw)
}

func (c *keyStoreCache) Set(ctx context.Context, config *models.InstanceConfig) error {
	raw, err := encodeCached(config)
	if err != nil {
		return err
	}
	return c.kv.SetItemWithExpiry(ctx, cacheKey, cacheTTL, raw)
}

func (c *keyStoreCache) SetIfAbsent(ctx context.Context, config *models.InstanceConfig) error {
	raw, err := encodeCached(config)
	if err != nil {
		return err
	}
	_, err = c.kv.SetItemWithExpiryNX(ctx, cacheKey, cacheTTL, raw)
	return err
}

func (c *keyStoreCache) Clear(ctx context.Context) error {
	_, err := c.kv.DeleteItem(ctx, cacheKey)
	return err
}
