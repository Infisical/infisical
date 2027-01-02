// Package models holds an org's OpenID Connect sign-in config.
// Spec: backend/src/domains/platform/user-federation/ee/models/oidc-config.ts.
package models

import (
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
)

// ConfigurationType is how the identity provider's endpoints are given.
type ConfigurationType string

const (
	ConfigurationCustom       ConfigurationType = "custom"
	ConfigurationDiscoveryURL ConfigurationType = "discoveryURL"
)

// Defaults for settings an admin leaves out.
const (
	DefaultSignatureAlgorithm = "RS256"
	DefaultMfaClaimName       = "amr"
	DefaultGroupsClaimName    = "groups"
)

// SignatureAlgorithms are the ID token signature algorithms a config may name.
var SignatureAlgorithms = []string{"RS256", "HS256", "RS512", "EdDSA"}

var baseScopes = []string{"profile", "email", "openid"}

// Record is an oidc_configs row, without the columns of the retired encryption scheme.
type Record struct {
	ID                        uuid.UUID
	OrgID                     uuid.UUID
	ConfigurationType         ConfigurationType
	DiscoveryURL              *string
	Issuer                    *string
	AuthorizationEndpoint     *string
	TokenEndpoint             *string
	UserinfoEndpoint          *string
	JwksURI                   *string
	AllowedEmailDomains       *string
	IsActive                  bool
	ManageGroupMemberships    bool
	JwtSignatureAlgorithm     string
	MfaClaimName              string
	MfaAmrValues              []string
	GroupsClaimName           string
	AdditionalScopes          []string
	EncryptedOidcClientID     []byte
	EncryptedOidcClientSecret []byte
	LastUsed                  *time.Time
	CreatedAt                 time.Time
	UpdatedAt                 time.Time
}

// Config is an org's OpenID Connect sign-in. One per org; at most one SSO method of an org is active at a time.
type Config struct {
	rec           Record
	lastUsedReset bool
}

// Settings is what an admin sets. The client ID and secret arrive encrypted under the org's data
// key; empty algorithm and claim names take the defaults.
type Settings struct {
	ConfigurationType         ConfigurationType
	DiscoveryURL              *string
	Issuer                    *string
	AuthorizationEndpoint     *string
	TokenEndpoint             *string
	UserinfoEndpoint          *string
	JwksURI                   *string
	AllowedEmailDomains       *string
	IsActive                  bool
	ManageGroupMemberships    bool
	JwtSignatureAlgorithm     string
	MfaClaimName              string
	MfaAmrValues              []string
	GroupsClaimName           string
	AdditionalScopes          []string
	EncryptedOidcClientID     []byte
	EncryptedOidcClientSecret []byte
}

func orDefault(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

func New(orgID uuid.UUID, settings Settings, now time.Time) *Config {
	return &Config{rec: Record{
		ID: uuid.New(), OrgID: orgID, ConfigurationType: settings.ConfigurationType,
		DiscoveryURL: settings.DiscoveryURL, Issuer: settings.Issuer, AuthorizationEndpoint: settings.AuthorizationEndpoint,
		TokenEndpoint: settings.TokenEndpoint, UserinfoEndpoint: settings.UserinfoEndpoint, JwksURI: settings.JwksURI,
		AllowedEmailDomains: settings.AllowedEmailDomains, IsActive: settings.IsActive,
		ManageGroupMemberships: settings.ManageGroupMemberships,
		JwtSignatureAlgorithm:  orDefault(settings.JwtSignatureAlgorithm, DefaultSignatureAlgorithm),
		MfaClaimName:           orDefault(settings.MfaClaimName, DefaultMfaClaimName),
		MfaAmrValues:           settings.MfaAmrValues,
		GroupsClaimName:        orDefault(settings.GroupsClaimName, DefaultGroupsClaimName),
		AdditionalScopes:       normalizeAdditionalScopes(settings.AdditionalScopes),
		EncryptedOidcClientID:  settings.EncryptedOidcClientID, EncryptedOidcClientSecret: settings.EncryptedOidcClientSecret,
		CreatedAt: now, UpdatedAt: now,
	}}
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

// ManagesGroupMemberships is whether members of the org's groups change only in the identity provider.
func (c *Config) ManagesGroupMemberships() bool {
	return c.rec.IsActive && c.rec.ManageGroupMemberships
}

// GroupsClaim is the claim group sync reads the user's groups from.
func (c *Config) GroupsClaim() string { return c.rec.GroupsClaimName }

// Scope is the space-separated scopes a sign-in requests.
func (c *Config) Scope() string {
	return strings.Join(append(slices.Clone(baseScopes), c.rec.AdditionalScopes...), " ")
}

// SendsVerificationCodes is whether first-time sign-ins are sent a verification code by email,
// which needs working SMTP: through an active config, unless the org trusts the emails its
// identity provider sends.
func (c *Config) SendsVerificationCodes(orgTrustsSsoEmails bool) bool {
	return c.rec.IsActive && !orgTrustsSsoEmails
}

// AllowsEmail is whether the address is on an allowed domain. No allowed domains means any email may sign in.
func (c *Config) AllowsEmail(email string) bool {
	allowed := ""
	if c.rec.AllowedEmailDomains != nil {
		allowed = *c.rec.AllowedEmailDomains
	}
	return matchesAllowedEmailDomain(email, allowed)
}

// IsLastUsedReset is whether a change since the config was loaded cleared its last use, which the
// store must then write.
func (c *Config) IsLastUsedReset() bool { return c.lastUsedReset }

func (c *Config) RecordUse(now time.Time) { c.rec.LastUsed = &now }

// NullableStrings is a patch field that tells "left out" from "set to null".
type NullableStrings struct {
	Set   bool
	Value []string
}

// Patch changes a config; nil and unset fields keep their value.
type Patch struct {
	ConfigurationType         *ConfigurationType
	DiscoveryURL              *string
	Issuer                    *string
	AuthorizationEndpoint     *string
	TokenEndpoint             *string
	UserinfoEndpoint          *string
	JwksURI                   *string
	AllowedEmailDomains       *string
	IsActive                  *bool
	ManageGroupMemberships    *bool
	JwtSignatureAlgorithm     *string
	MfaClaimName              *string
	MfaAmrValues              NullableStrings
	GroupsClaimName           *string
	AdditionalScopes          NullableStrings
	EncryptedOidcClientID     []byte
	EncryptedOidcClientSecret []byte
}

// Change is what Reconfigure did to the connection.
type Change struct {
	ConnectionChanged bool
	// EnforcementMustBeDisabled: the connection of an active config changed, so SSO enforcement
	// already on has to be turned off until someone signs in through it again.
	EnforcementMustBeDisabled bool
}

// textChanged is whether a patch names a value other than the stored one. A stored null differs
// from every value, the empty string included, as in the TS isPatchValueChanged.
func textChanged(next, current *string) bool {
	return next != nil && (current == nil || *next != *current)
}

// Reconfigure applies the patch. secretsChanged says whether the client ID or secret differ from
// the stored ones, which only the caller can tell after decrypting.
func (c *Config) Reconfigure(patch Patch, secretsChanged bool) Change {
	rec := &c.rec
	wasActive := rec.IsActive
	changed := secretsChanged ||
		(patch.ConfigurationType != nil && *patch.ConfigurationType != rec.ConfigurationType) ||
		textChanged(patch.DiscoveryURL, rec.DiscoveryURL) || textChanged(patch.Issuer, rec.Issuer) ||
		textChanged(patch.AuthorizationEndpoint, rec.AuthorizationEndpoint) || textChanged(patch.TokenEndpoint, rec.TokenEndpoint) ||
		textChanged(patch.UserinfoEndpoint, rec.UserinfoEndpoint) || textChanged(patch.JwksURI, rec.JwksURI) ||
		(patch.JwtSignatureAlgorithm != nil && *patch.JwtSignatureAlgorithm != rec.JwtSignatureAlgorithm) ||
		(patch.IsActive != nil && *patch.IsActive != wasActive) ||
		// The order domains or scopes are listed in doesn't change who may sign in or what is requested.
		(patch.AllowedEmailDomains != nil && canonicalDomains(patch.AllowedEmailDomains) != canonicalDomains(rec.AllowedEmailDomains)) ||
		(patch.AdditionalScopes.Set && canonicalScopes(patch.AdditionalScopes.Value) != canonicalScopes(rec.AdditionalScopes))

	if patch.ConfigurationType != nil {
		rec.ConfigurationType = *patch.ConfigurationType
	}
	for _, field := range []struct{ next, stored **string }{
		{&patch.DiscoveryURL, &rec.DiscoveryURL}, {&patch.Issuer, &rec.Issuer},
		{&patch.AuthorizationEndpoint, &rec.AuthorizationEndpoint}, {&patch.TokenEndpoint, &rec.TokenEndpoint},
		{&patch.UserinfoEndpoint, &rec.UserinfoEndpoint}, {&patch.JwksURI, &rec.JwksURI},
		{&patch.AllowedEmailDomains, &rec.AllowedEmailDomains},
	} {
		if *field.next != nil {
			*field.stored = *field.next
		}
	}
	if patch.IsActive != nil {
		rec.IsActive = *patch.IsActive
	}
	if patch.ManageGroupMemberships != nil {
		rec.ManageGroupMemberships = *patch.ManageGroupMemberships
	}
	if patch.JwtSignatureAlgorithm != nil {
		rec.JwtSignatureAlgorithm = *patch.JwtSignatureAlgorithm
	}
	if patch.MfaClaimName != nil {
		rec.MfaClaimName = *patch.MfaClaimName
	}
	if patch.MfaAmrValues.Set {
		rec.MfaAmrValues = slices.Clone(patch.MfaAmrValues.Value)
	}
	if patch.GroupsClaimName != nil {
		rec.GroupsClaimName = *patch.GroupsClaimName
	}
	if patch.AdditionalScopes.Set {
		rec.AdditionalScopes = normalizeAdditionalScopes(patch.AdditionalScopes.Value)
	}
	if patch.EncryptedOidcClientID != nil {
		rec.EncryptedOidcClientID = patch.EncryptedOidcClientID
	}
	if patch.EncryptedOidcClientSecret != nil {
		rec.EncryptedOidcClientSecret = patch.EncryptedOidcClientSecret
	}
	if changed {
		rec.LastUsed = nil
		c.lastUsedReset = true
	}
	return Change{ConnectionChanged: changed, EnforcementMustBeDisabled: changed && wasActive}
}

// normalizeAdditionalScopes drops blanks, duplicates and the scopes every sign-in requests; none left is nil.
func normalizeAdditionalScopes(scopes []string) []string {
	var extra []string
	for _, scope := range scopes {
		scope = strings.TrimSpace(scope)
		if scope == "" || slices.Contains(baseScopes, scope) || slices.Contains(extra, scope) {
			continue
		}
		extra = append(extra, scope)
	}
	return extra
}

func canonicalScopes(scopes []string) string {
	sorted := normalizeAdditionalScopes(scopes)
	slices.Sort(sorted)
	return strings.Join(sorted, " ")
}

func normalizeDomain(domain string) string {
	return strings.ToLower(strings.TrimSpace(strings.TrimPrefix(domain, "@")))
}

func canonicalDomains(domains *string) string {
	var unique []string
	if domains != nil {
		for _, entry := range strings.Split(*domains, ",") {
			entry = strings.TrimSpace(entry)
			if entry == "" {
				continue
			}
			if domain := normalizeDomain(entry); !slices.Contains(unique, domain) {
				unique = append(unique, domain)
			}
		}
	}
	slices.Sort(unique)
	return strings.Join(unique, ", ")
}

// matchesAllowedEmailDomain ports lib/validator/email-domain-matcher.ts: "*.example.com" allows
// example.com and its subdomains, never a domain that merely starts with it.
func matchesAllowedEmailDomain(email, allowed string) bool {
	if strings.TrimSpace(allowed) == "" {
		return true
	}
	parts := strings.Split(email, "@")
	if len(parts) != 2 || strings.TrimSpace(parts[1]) == "" {
		return false
	}
	emailDomain := strings.ToLower(strings.TrimSpace(parts[1]))
	for _, pattern := range strings.Split(allowed, ",") {
		pattern = normalizeDomain(strings.TrimSpace(pattern))
		if pattern == "" {
			continue
		}
		if suffix, isWildcard := strings.CutPrefix(pattern, "*."); isWildcard {
			suffix = strings.TrimSpace(suffix)
			if suffix != "" && (emailDomain == suffix || strings.HasSuffix(emailDomain, "."+suffix)) {
				return true
			}
		} else if emailDomain == pattern {
			return true
		}
	}
	return false
}
