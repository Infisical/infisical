// Package models holds an org's SAML sign-in config.
// Spec: backend/src/domains/platform/user-federation/ee/models/saml-config.ts.
package models

import (
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Provider is the identity provider product a config talks to.
type Provider string

const (
	ProviderOkta      Provider = "okta-saml"
	ProviderAzure     Provider = "azure-saml"
	ProviderJumpcloud Provider = "jumpcloud-saml"
	ProviderGoogle    Provider = "google-saml"
	ProviderKeycloak  Provider = "keycloak-saml"
	ProviderAuth0     Provider = "auth0-saml"
)

// Providers lists every provider, in the order the API documents them.
var Providers = []Provider{ProviderOkta, ProviderAzure, ProviderJumpcloud, ProviderGoogle, ProviderKeycloak, ProviderAuth0}

// sendsGroupClaims is whether Infisical reads group claims from the provider.
func (p Provider) sendsGroupClaims() bool { return p == ProviderGoogle }

const (
	certificateRequired  = "A certificate is required to activate SAML SSO. Add your identity provider's X.509 certificate and try again."
	groupSyncUnsupported = "Group sync is not supported for this SAML provider."
)

// Record is a saml_configs row, without the columns of the retired encryption scheme.
type Record struct {
	ID                       uuid.UUID
	OrgID                    uuid.UUID
	AuthProvider             Provider
	IsActive                 bool
	EnableGroupSync          bool
	MfaSignalAttribute       *string
	MfaAuthnContexts         []string
	MfaAttributeValues       []string
	EncryptedSamlEntryPoint  []byte
	EncryptedSamlIssuer      []byte
	EncryptedSamlCertificate []byte
	LastUsed                 *time.Time
	CreatedAt                time.Time
	UpdatedAt                time.Time
}

// Config is an org's SAML sign-in. One per org; at most one SSO method of an org is active at a time.
type Config struct {
	rec           Record
	lastUsedReset bool
}

// AssertCertificateFor refuses activating a config with no certificate. An inactive draft may lack
// one: the UI creates it to get the config ID the ACS URL is built from, which the admin needs
// before their identity provider issues the certificate.
func AssertCertificateFor(isActive, hasCertificate bool) error {
	if isActive && !hasCertificate {
		return errutil.BadRequest("%s", certificateRequired)
	}
	return nil
}

// Settings is what an admin sets. The entry point, issuer and certificate arrive encrypted under
// the org's data key.
type Settings struct {
	AuthProvider             Provider
	IsActive                 bool
	EnableGroupSync          bool
	MfaSignalAttribute       *string
	MfaAuthnContexts         []string
	MfaAttributeValues       []string
	EncryptedSamlEntryPoint  []byte
	EncryptedSamlIssuer      []byte
	EncryptedSamlCertificate []byte
}

// New builds a config. hasCertificate is whether the certificate is non-empty, which only the
// caller can tell before encrypting.
func New(orgID uuid.UUID, settings Settings, hasCertificate bool, now time.Time) (*Config, error) {
	if err := AssertCertificateFor(settings.IsActive, hasCertificate); err != nil {
		return nil, err
	}
	if settings.EnableGroupSync && !settings.AuthProvider.sendsGroupClaims() {
		return nil, errutil.BadRequest("%s", groupSyncUnsupported)
	}
	return &Config{rec: Record{
		ID: uuid.New(), OrgID: orgID, AuthProvider: settings.AuthProvider, IsActive: settings.IsActive,
		EnableGroupSync: settings.EnableGroupSync, MfaSignalAttribute: settings.MfaSignalAttribute,
		MfaAuthnContexts: settings.MfaAuthnContexts, MfaAttributeValues: settings.MfaAttributeValues,
		EncryptedSamlEntryPoint: settings.EncryptedSamlEntryPoint, EncryptedSamlIssuer: settings.EncryptedSamlIssuer,
		EncryptedSamlCertificate: settings.EncryptedSamlCertificate, CreatedAt: now, UpdatedAt: now,
	}}, nil
}

// Restore trusts stored data; only stores call it.
func Restore(rec *Record) *Config { return &Config{rec: *rec} }

func (c *Config) ID() uuid.UUID    { return c.rec.ID }
func (c *Config) OrgID() uuid.UUID { return c.rec.OrgID }
func (c *Config) IsActive() bool   { return c.rec.IsActive }

// Record copies the config's data, for stores and wire shapes.
func (c *Config) Record() *Record {
	rec := c.rec
	return &rec
}

// HasBeenUsed is whether someone signed in through the config as it stands. Enforcing SSO needs
// that first, so a broken config can't lock everyone out.
func (c *Config) HasBeenUsed() bool { return c.rec.LastUsed != nil }

// SyncsGroups is whether sign-ins sync the user's groups. The caller still checks the plan includes groups.
func (c *Config) SyncsGroups() bool { return c.rec.EnableGroupSync }

// IsLastUsedReset is whether a change since the config was loaded cleared its last use, which the
// store must then write.
func (c *Config) IsLastUsedReset() bool { return c.lastUsedReset }

func (c *Config) RecordUse(now time.Time) { c.rec.LastUsed = &now }

// NullableString is a patch field that tells "left out" from "set to null".
type NullableString struct {
	Set   bool
	Value *string
}

// NullableStrings is a patch field that tells "left out" from "set to null".
type NullableStrings struct {
	Set   bool
	Value []string
}

// Patch changes a config; nil and unset fields keep their value.
type Patch struct {
	AuthProvider             *Provider
	IsActive                 *bool
	EnableGroupSync          *bool
	MfaSignalAttribute       NullableString
	MfaAuthnContexts         NullableStrings
	MfaAttributeValues       NullableStrings
	EncryptedSamlEntryPoint  []byte
	EncryptedSamlIssuer      []byte
	EncryptedSamlCertificate []byte
}

// Change is what Reconfigure did to the connection.
type Change struct {
	ConnectionChanged bool
	// EnforcementMustBeDisabled: the connection of an active config changed, so SSO enforcement
	// already on has to be turned off until someone signs in through it again.
	EnforcementMustBeDisabled bool
}

// Reconfigure applies the patch. secretsChanged says whether the entry point, issuer or certificate
// differ from the stored ones, and hasCertificate whether the resulting certificate is non-empty;
// only the caller can tell, after decrypting. A refusal leaves the config as it was.
func (c *Config) Reconfigure(patch Patch, secretsChanged, hasCertificate bool) (Change, error) {
	wasActive := c.rec.IsActive
	provider := c.rec.AuthProvider
	if patch.AuthProvider != nil {
		provider = *patch.AuthProvider
	}
	if patch.EnableGroupSync != nil && *patch.EnableGroupSync && !provider.sendsGroupClaims() {
		return Change{}, errutil.BadRequest("%s", groupSyncUnsupported)
	}
	active := wasActive
	if patch.IsActive != nil {
		active = *patch.IsActive
	}
	if active && !hasCertificate {
		return Change{}, errutil.BadRequest("%s", certificateRequired)
	}
	connectionChanged := secretsChanged || provider != c.rec.AuthProvider || active != wasActive ||
		(patch.EnableGroupSync != nil && *patch.EnableGroupSync != c.rec.EnableGroupSync)

	c.rec.AuthProvider, c.rec.IsActive = provider, active
	if patch.EnableGroupSync != nil {
		c.rec.EnableGroupSync = *patch.EnableGroupSync
	}
	if patch.MfaSignalAttribute.Set {
		c.rec.MfaSignalAttribute = patch.MfaSignalAttribute.Value
	}
	if patch.MfaAuthnContexts.Set {
		c.rec.MfaAuthnContexts = slices.Clone(patch.MfaAuthnContexts.Value)
	}
	if patch.MfaAttributeValues.Set {
		c.rec.MfaAttributeValues = slices.Clone(patch.MfaAttributeValues.Value)
	}
	if patch.EncryptedSamlEntryPoint != nil {
		c.rec.EncryptedSamlEntryPoint = patch.EncryptedSamlEntryPoint
	}
	if patch.EncryptedSamlIssuer != nil {
		c.rec.EncryptedSamlIssuer = patch.EncryptedSamlIssuer
	}
	if patch.EncryptedSamlCertificate != nil {
		c.rec.EncryptedSamlCertificate = patch.EncryptedSamlCertificate
	}
	if connectionChanged {
		c.rec.LastUsed = nil
		c.lastUsedReset = true
	}
	// Moving to a provider that sends no group claims turns off group sync left on from the previous one.
	if c.rec.EnableGroupSync && !provider.sendsGroupClaims() {
		c.rec.EnableGroupSync = false
	}
	return Change{ConnectionChanged: connectionChanged, EnforcementMustBeDisabled: connectionChanged && wasActive}, nil
}
