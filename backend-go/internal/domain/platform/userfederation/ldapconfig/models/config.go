// Package models holds an org's LDAP sign-in config and its group maps.
// Spec: backend/src/domains/platform/user-federation/ee/models/ldap-config.ts.
package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Record is an ldap_configs row, without the columns of the retired encryption scheme.
type Record struct {
	ID                                uuid.UUID
	OrgID                             uuid.UUID
	IsActive                          bool
	URL                               string
	SearchBase                        string
	SearchFilter                      string
	GroupSearchBase                   string
	GroupSearchFilter                 string
	UniqueUserAttribute               string
	EncryptedLdapBindDN               []byte
	EncryptedLdapBindPass             []byte
	EncryptedLdapCaCertificate        []byte
	EncryptedLdapClientCertificate    []byte
	EncryptedLdapClientKeyCertificate []byte
	LastUsed                          *time.Time
	CreatedAt                         time.Time
	UpdatedAt                         time.Time
}

// Config is an org's LDAP sign-in. One per org; at most one SSO method of an org is active at a
// time. It records its last sign-in, which enforcing SSO through it requires.
type Config struct {
	rec           Record
	lastUsedReset bool
}

// Settings is what an admin sets. The bind DN, bind password and certificates arrive encrypted
// under the org's data key; nil is no certificate.
type Settings struct {
	IsActive                          bool
	URL                               string
	SearchBase                        string
	SearchFilter                      string
	GroupSearchBase                   string
	GroupSearchFilter                 string
	UniqueUserAttribute               string
	EncryptedLdapBindDN               []byte
	EncryptedLdapBindPass             []byte
	EncryptedLdapCaCertificate        []byte
	EncryptedLdapClientCertificate    []byte
	EncryptedLdapClientKeyCertificate []byte
}

// AssertMtlsPaired refuses a client certificate without its key, or a key without its
// certificate, whether plain or encrypted.
func AssertMtlsPaired(hasClientCertificate, hasClientKey bool) error {
	if hasClientCertificate != hasClientKey {
		return errutil.BadRequest("clientCertificate and clientKeyCertificate must be provided together for mTLS.")
	}
	return nil
}

func New(orgID uuid.UUID, settings Settings, now time.Time) (*Config, error) {
	if err := AssertMtlsPaired(len(settings.EncryptedLdapClientCertificate) > 0, len(settings.EncryptedLdapClientKeyCertificate) > 0); err != nil {
		return nil, err
	}
	return &Config{rec: Record{
		ID: uuid.New(), OrgID: orgID, IsActive: settings.IsActive, URL: settings.URL, SearchBase: settings.SearchBase,
		SearchFilter: settings.SearchFilter, GroupSearchBase: settings.GroupSearchBase,
		GroupSearchFilter: settings.GroupSearchFilter, UniqueUserAttribute: settings.UniqueUserAttribute,
		EncryptedLdapBindDN: settings.EncryptedLdapBindDN, EncryptedLdapBindPass: settings.EncryptedLdapBindPass,
		EncryptedLdapCaCertificate:        settings.EncryptedLdapCaCertificate,
		EncryptedLdapClientCertificate:    settings.EncryptedLdapClientCertificate,
		EncryptedLdapClientKeyCertificate: settings.EncryptedLdapClientKeyCertificate,
		CreatedAt:                         now, UpdatedAt: now,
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

// HasBeenUsed is whether someone signed in through the config as it stands.
func (c *Config) HasBeenUsed() bool { return c.rec.LastUsed != nil }

// IsLastUsedReset is whether a change since the config was loaded cleared its last use, which the
// store must then write.
func (c *Config) IsLastUsedReset() bool { return c.lastUsedReset }

func (c *Config) RecordUse(now time.Time) { c.rec.LastUsed = &now }

// AssertGroupSearchConfigured refuses mapping groups without a group search base: a group map
// resolves an LDAP group by CN under it.
func (c *Config) AssertGroupSearchConfigured() error {
	if c.rec.GroupSearchBase == "" {
		return errutil.BadRequest("Configure a group search base in your LDAP configuration in order to proceed.")
	}
	return nil
}

// Certificate is a patch to a client certificate or key: left out, removed, or replaced.
type Certificate struct {
	Set   bool
	Value []byte
}

// Patch changes a config; nil and unset fields keep their value.
type Patch struct {
	IsActive                          *bool
	URL                               *string
	SearchBase                        *string
	SearchFilter                      *string
	GroupSearchBase                   *string
	GroupSearchFilter                 *string
	UniqueUserAttribute               *string
	EncryptedLdapBindDN               []byte
	EncryptedLdapBindPass             []byte
	EncryptedLdapCaCertificate        Certificate
	EncryptedLdapClientCertificate    Certificate
	EncryptedLdapClientKeyCertificate Certificate
}

// Change is what Reconfigure did to the connection.
type Change struct {
	ConnectionChanged bool
	// EnforcementMustBeDisabled: the connection of an active config changed, so SSO enforcement
	// already on has to be turned off until someone signs in through it again.
	EnforcementMustBeDisabled bool
}

func textChanged(next *string, current string) bool { return next != nil && *next != current }

// Reconfigure applies the patch, or refuses it and leaves the config as it was when the client
// certificate and key would no longer pair. credentialsChanged says whether the bind DN, bind
// password or a certificate differ from the stored ones, which only the caller can tell after
// decrypting. Group search fields change which groups sync, not whether anyone can sign in, so
// they never count as a connection change.
func (c *Config) Reconfigure(patch Patch, credentialsChanged bool) (Change, error) {
	rec := &c.rec
	wasActive := rec.IsActive
	changed := credentialsChanged || (patch.IsActive != nil && *patch.IsActive != wasActive) ||
		textChanged(patch.URL, rec.URL) || textChanged(patch.SearchBase, rec.SearchBase) ||
		textChanged(patch.SearchFilter, rec.SearchFilter) || textChanged(patch.UniqueUserAttribute, rec.UniqueUserAttribute)

	clientCertificate, clientKey := rec.EncryptedLdapClientCertificate, rec.EncryptedLdapClientKeyCertificate
	if patch.EncryptedLdapClientCertificate.Set {
		clientCertificate = patch.EncryptedLdapClientCertificate.Value
	}
	if patch.EncryptedLdapClientKeyCertificate.Set {
		clientKey = patch.EncryptedLdapClientKeyCertificate.Value
	}
	if err := AssertMtlsPaired(len(clientCertificate) > 0, len(clientKey) > 0); err != nil {
		return Change{}, err
	}

	if patch.IsActive != nil {
		rec.IsActive = *patch.IsActive
	}
	for _, field := range []struct {
		next   *string
		stored *string
	}{
		{patch.URL, &rec.URL}, {patch.SearchBase, &rec.SearchBase}, {patch.SearchFilter, &rec.SearchFilter},
		{patch.GroupSearchBase, &rec.GroupSearchBase}, {patch.GroupSearchFilter, &rec.GroupSearchFilter},
		{patch.UniqueUserAttribute, &rec.UniqueUserAttribute},
	} {
		if field.next != nil {
			*field.stored = *field.next
		}
	}
	if patch.EncryptedLdapBindDN != nil {
		rec.EncryptedLdapBindDN = patch.EncryptedLdapBindDN
	}
	if patch.EncryptedLdapBindPass != nil {
		rec.EncryptedLdapBindPass = patch.EncryptedLdapBindPass
	}
	if patch.EncryptedLdapCaCertificate.Set {
		rec.EncryptedLdapCaCertificate = patch.EncryptedLdapCaCertificate.Value
	}
	rec.EncryptedLdapClientCertificate, rec.EncryptedLdapClientKeyCertificate = clientCertificate, clientKey
	if changed {
		rec.LastUsed = nil
		c.lastUsedReset = true
	}
	return Change{ConnectionChanged: changed, EnforcementMustBeDisabled: changed && wasActive}, nil
}
