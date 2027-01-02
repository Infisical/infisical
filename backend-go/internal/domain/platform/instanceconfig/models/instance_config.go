// Package models holds the instance's configuration and its rules.
// Spec: backend/src/domains/platform/instance-config-core/.
//
// The instance has exactly one configuration: the super_admin row. It mixes several concerns (setup
// state, who may sign up, how users may log in, branding, app credentials encrypted with the root
// key, env overrides). InstanceConfig is the one model for the row; consumers ask LoginPolicy and
// SignUpPolicy instead of reading columns, and handlers read Settings, which never carries ciphertext.
package models

import (
	"encoding/base64"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// ID is the primary key of the single super_admin row.
var ID = uuid.Nil

// Record is the super_admin row as stored, plus the default auth org's joined columns.
type Record struct {
	ID                      uuid.UUID
	InstanceID              uuid.UUID
	Initialized             *bool
	AllowSignUp             *bool
	AllowedSignUpDomain     *string
	TrustLdapEmails         *bool
	DefaultAuthOrgID        *string
	EnabledLoginMethods     []string
	AuthConsentContent      *string
	PageFrameContent        *string
	AdminIdentityIDs        []string
	FipsEnabled             bool
	OnboardingCompleted     bool
	AllowedStorageHostnames []string
	SlackCommandsEnabled    bool
	CreatedAt               time.Time
	UpdatedAt               time.Time

	EncryptedSlackClientID                   []byte
	EncryptedSlackClientSecret               []byte
	EncryptedSlackSigningSecret              []byte
	EncryptedMicrosoftTeamsAppID             []byte
	EncryptedMicrosoftTeamsClientSecret      []byte
	EncryptedMicrosoftTeamsBotID             []byte
	EncryptedGitHubAppConnectionClientID     []byte
	EncryptedGitHubAppConnectionClientSecret []byte
	EncryptedGitHubAppConnectionSlug         []byte
	EncryptedGitHubAppConnectionID           []byte
	EncryptedGitHubAppConnectionPrivateKey   []byte
	EncryptedEnvOverrides                    []byte

	DefaultAuthOrgSlug         *string
	DefaultAuthOrgAuthEnforced *bool
	DefaultAuthOrgAuthMethod   *string
}

// Settings is what the admin console and the public config route may show: the row without ciphertext.
type Settings struct {
	ID                         uuid.UUID
	InstanceID                 uuid.UUID
	Initialized                *bool
	AllowSignUp                *bool
	AllowedSignUpDomain        *string
	TrustLdapEmails            *bool
	DefaultAuthOrgID           *string
	EnabledLoginMethods        []string
	AuthConsentContent         *string
	PageFrameContent           *string
	AdminIdentityIDs           []string
	FipsEnabled                bool
	OnboardingCompleted        bool
	AllowedStorageHostnames    []string
	SlackCommandsEnabled       bool
	CreatedAt                  time.Time
	UpdatedAt                  time.Time
	DefaultAuthOrgSlug         *string
	DefaultAuthOrgAuthEnforced *bool
	DefaultAuthOrgAuthMethod   *string
}

type InstanceConfig struct {
	rec Record
}

// New returns the configuration of an instance that has not been set up yet.
func New(fipsEnabled bool) *InstanceConfig {
	initialized, allowSignUp := false, true
	return &InstanceConfig{rec: Record{
		ID: ID, InstanceID: uuid.New(), Initialized: &initialized, AllowSignUp: &allowSignUp, FipsEnabled: fipsEnabled,
	}}
}

// Restore rebuilds the configuration from stored data without validating it. Only stores call it.
func Restore(rec Record) *InstanceConfig {
	if rec.DefaultAuthOrgSlug != nil && *rec.DefaultAuthOrgSlug == "" {
		rec.DefaultAuthOrgSlug = nil
	}
	return &InstanceConfig{rec: rec}
}

// Record returns the row as stores and the shared cache write it.
func (c *InstanceConfig) Record() Record { return c.rec }

func (c *InstanceConfig) UpdatedAt() time.Time { return c.rec.UpdatedAt }

func (c *InstanceConfig) Settings() Settings {
	r := c.rec
	return Settings{
		ID: r.ID, InstanceID: r.InstanceID, Initialized: r.Initialized, AllowSignUp: r.AllowSignUp,
		AllowedSignUpDomain: r.AllowedSignUpDomain, TrustLdapEmails: r.TrustLdapEmails,
		DefaultAuthOrgID: r.DefaultAuthOrgID, EnabledLoginMethods: r.EnabledLoginMethods,
		AuthConsentContent: r.AuthConsentContent, PageFrameContent: r.PageFrameContent,
		AdminIdentityIDs: r.AdminIdentityIDs, FipsEnabled: r.FipsEnabled, OnboardingCompleted: r.OnboardingCompleted,
		AllowedStorageHostnames: r.AllowedStorageHostnames, SlackCommandsEnabled: r.SlackCommandsEnabled,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, DefaultAuthOrgSlug: r.DefaultAuthOrgSlug,
		DefaultAuthOrgAuthEnforced: r.DefaultAuthOrgAuthEnforced, DefaultAuthOrgAuthMethod: r.DefaultAuthOrgAuthMethod,
	}
}

func (c *InstanceConfig) LoginPolicy() LoginPolicy {
	return LoginPolicy{
		enabledLoginMethods: c.rec.EnabledLoginMethods, trustLdapEmails: c.rec.TrustLdapEmails,
		defaultAuthOrgID: c.rec.DefaultAuthOrgID,
	}
}

func (c *InstanceConfig) SignUpPolicy() SignUpPolicy {
	return SignUpPolicy{allowSignUp: c.rec.AllowSignUp, allowedSignUpDomain: c.rec.AllowedSignUpDomain}
}

func (c *InstanceConfig) IsAdminIdentity(identityID string) bool {
	return slices.ContainsFunc(c.rec.AdminIdentityIDs, func(id string) bool { return strings.EqualFold(id, identityID) })
}

// SignUpPolicyChange carries the submitted sign-up settings; a nil field keeps what is stored.
// ClearAllowedDomain removes the domain restriction.
type SignUpPolicyChange struct {
	AllowSignUp         *bool
	AllowedSignUpDomain *string
	ClearAllowedDomain  bool
}

func (c *InstanceConfig) ChangeSignUpPolicy(change SignUpPolicyChange) {
	if change.AllowSignUp != nil {
		c.rec.AllowSignUp = change.AllowSignUp
	}
	if change.ClearAllowedDomain {
		c.rec.AllowedSignUpDomain = nil
	} else if change.AllowedSignUpDomain != nil {
		c.rec.AllowedSignUpDomain = change.AllowedSignUpDomain
	}
}

func (c *InstanceConfig) ChangeLoginMethods(methods []LoginMethod) error {
	if err := validateLoginMethods(methods); err != nil {
		return err
	}
	enabled := make([]string, len(methods))
	for i, m := range methods {
		enabled[i] = string(m)
	}
	c.rec.EnabledLoginMethods = enabled
	return nil
}

func (c *InstanceConfig) ChangeTrustLdapEmails(trust bool) { c.rec.TrustLdapEmails = &trust }

// ChangeDefaultAuthOrg selects the organization users are sent to for login; nil clears it. The
// joined org columns are refreshed by the next read.
func (c *InstanceConfig) ChangeDefaultAuthOrg(orgID *string) { c.rec.DefaultAuthOrgID = orgID }

func (c *InstanceConfig) ChangeBranding(authConsentContent, pageFrameContent *string) {
	if authConsentContent != nil {
		c.rec.AuthConsentContent = authConsentContent
	}
	if pageFrameContent != nil {
		c.rec.PageFrameContent = pageFrameContent
	}
}

func (c *InstanceConfig) ChangeAllowedStorageHostnames(hostnames []string) {
	c.rec.AllowedStorageHostnames = slices.Clone(hostnames)
	if c.rec.AllowedStorageHostnames == nil {
		c.rec.AllowedStorageHostnames = []string{}
	}
}

func (c *InstanceConfig) ChangeOnboardingStatus(completed bool) {
	c.rec.OnboardingCompleted = completed
}

func (c *InstanceConfig) AssertNotSetUp() error {
	if c.rec.Initialized != nil && *c.rec.Initialized {
		return errutil.Conflict("Instance has already been set up")
	}
	return nil
}

// CompleteSetup marks the instance set up; closeSignUp also stops further sign-ups.
func (c *InstanceConfig) CompleteSetup(closeSignUp bool) error {
	if err := c.AssertNotSetUp(); err != nil {
		return err
	}
	initialized := true
	c.rec.Initialized = &initialized
	if closeSignUp {
		closed := false
		c.rec.AllowSignUp = &closed
	}
	return nil
}

func (c *InstanceConfig) GrantAdminIdentity(identityID string) {
	if c.IsAdminIdentity(identityID) {
		return
	}
	c.rec.AdminIdentityIDs = append(slices.Clone(c.rec.AdminIdentityIDs), strings.ToLower(identityID))
}

func (c *InstanceConfig) RevokeAdminIdentity(identityID string) error {
	if !c.IsAdminIdentity(identityID) {
		return errutil.BadRequest("Identity does not have super admin access").WithName("Identity")
	}
	c.rec.AdminIdentityIDs = slices.DeleteFunc(slices.Clone(c.rec.AdminIdentityIDs), func(id string) bool {
		return strings.EqualFold(id, identityID)
	})
	return nil
}

func (c *InstanceConfig) ChangeSlackCredentials(change SlackCredentialsChange, encrypt Cipher) error {
	clientID, err := encryptIfGiven("Slack client ID", change.ClientID, c.rec.EncryptedSlackClientID, false, encrypt)
	if err != nil {
		return err
	}
	clientSecret, err := encryptIfGiven("Slack client secret", change.ClientSecret, c.rec.EncryptedSlackClientSecret, false, encrypt)
	if err != nil {
		return err
	}
	signingSecret, err := encryptIfGiven("Slack signing secret", change.SigningSecret, c.rec.EncryptedSlackSigningSecret, false, encrypt)
	if err != nil {
		return err
	}
	c.rec.EncryptedSlackClientID, c.rec.EncryptedSlackClientSecret, c.rec.EncryptedSlackSigningSecret = clientID, clientSecret, signingSecret
	return nil
}

func (c *InstanceConfig) ChangeSlackCommandsEnabled(enabled bool) {
	c.rec.SlackCommandsEnabled = enabled
}

func (c *InstanceConfig) ChangeMicrosoftTeamsCredentials(change MicrosoftTeamsCredentialsChange, encrypt Cipher) error {
	appID, err := encryptIfGiven("Microsoft Teams app ID", change.AppID, c.rec.EncryptedMicrosoftTeamsAppID, false, encrypt)
	if err != nil {
		return err
	}
	clientSecret, err := encryptIfGiven("Microsoft Teams client secret", change.ClientSecret, c.rec.EncryptedMicrosoftTeamsClientSecret, false, encrypt)
	if err != nil {
		return err
	}
	botID, err := encryptIfGiven("Microsoft Teams bot ID", change.BotID, c.rec.EncryptedMicrosoftTeamsBotID, false, encrypt)
	if err != nil {
		return err
	}
	c.rec.EncryptedMicrosoftTeamsAppID, c.rec.EncryptedMicrosoftTeamsClientSecret, c.rec.EncryptedMicrosoftTeamsBotID = appID, clientSecret, botID
	return nil
}

func (c *InstanceConfig) ChangeGitHubAppCredentials(change GitHubAppCredentialsChange, encrypt Cipher) error {
	fields := []struct {
		label  string
		value  *string
		stored *[]byte
	}{
		{"GitHub app client ID", change.ClientID, &c.rec.EncryptedGitHubAppConnectionClientID},
		{"GitHub app client secret", change.ClientSecret, &c.rec.EncryptedGitHubAppConnectionClientSecret},
		{"GitHub app slug", change.AppSlug, &c.rec.EncryptedGitHubAppConnectionSlug},
		{"GitHub app ID", change.AppID, &c.rec.EncryptedGitHubAppConnectionID},
		{"GitHub app private key", change.PrivateKey, &c.rec.EncryptedGitHubAppConnectionPrivateKey},
	}
	encrypted := make([][]byte, len(fields))
	for i, f := range fields {
		var err error
		if encrypted[i], err = encryptIfGiven(f.label, f.value, *f.stored, true, encrypt); err != nil {
			return err
		}
	}
	for i, f := range fields {
		*f.stored = encrypted[i]
	}
	return nil
}

func (c *InstanceConfig) ReplaceEnvOverrides(overrides EnvOverrides, encrypt Cipher) error {
	encrypted, err := encrypt(overrides.Bytes())
	if err != nil {
		return err
	}
	c.rec.EncryptedEnvOverrides = encrypted
	return nil
}

func (c *InstanceConfig) SlackCredentials(decrypt Cipher) (SlackAppCredentials, error) {
	var creds SlackAppCredentials
	var err error
	if creds.ClientID, err = decryptText(c.rec.EncryptedSlackClientID, decrypt); err != nil {
		return creds, err
	}
	if creds.ClientSecret, err = decryptText(c.rec.EncryptedSlackClientSecret, decrypt); err != nil {
		return creds, err
	}
	creds.SigningSecret, err = decryptText(c.rec.EncryptedSlackSigningSecret, decrypt)
	return creds, err
}

func (c *InstanceConfig) MicrosoftTeamsCredentials(decrypt Cipher) (MicrosoftTeamsAppCredentials, error) {
	var creds MicrosoftTeamsAppCredentials
	var err error
	if creds.AppID, err = decryptText(c.rec.EncryptedMicrosoftTeamsAppID, decrypt); err != nil {
		return creds, err
	}
	if creds.ClientSecret, err = decryptText(c.rec.EncryptedMicrosoftTeamsClientSecret, decrypt); err != nil {
		return creds, err
	}
	creds.BotID, err = decryptText(c.rec.EncryptedMicrosoftTeamsBotID, decrypt)
	return creds, err
}

func (c *InstanceConfig) GitHubAppCredentials(decrypt Cipher) (GitHubAppCredentials, error) {
	var creds GitHubAppCredentials
	targets := []struct {
		text   *string
		stored []byte
	}{
		{&creds.ClientID, c.rec.EncryptedGitHubAppConnectionClientID},
		{&creds.ClientSecret, c.rec.EncryptedGitHubAppConnectionClientSecret},
		{&creds.AppSlug, c.rec.EncryptedGitHubAppConnectionSlug},
		{&creds.AppID, c.rec.EncryptedGitHubAppConnectionID},
		{&creds.PrivateKey, c.rec.EncryptedGitHubAppConnectionPrivateKey},
	}
	for _, t := range targets {
		var err error
		if *t.text, err = decryptText(t.stored, decrypt); err != nil {
			return creds, err
		}
	}
	return creds, nil
}

func (c *InstanceConfig) EnvOverrides(decrypt Cipher) (EnvOverrides, error) {
	if c.rec.EncryptedEnvOverrides == nil {
		return NoEnvOverrides(), nil
	}
	plain, err := decrypt(c.rec.EncryptedEnvOverrides)
	if err != nil {
		return EnvOverrides{}, err
	}
	return EnvOverridesFromBytes(plain)
}

// EnvOverridesVersion identifies the stored overrides, so a resolution can be reused until they change.
func (c *InstanceConfig) EnvOverridesVersion() string {
	return base64.StdEncoding.EncodeToString(c.rec.EncryptedEnvOverrides)
}
