package models

import (
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// LDAPAllowedField is an attribute the LDAP user must carry, with the comma separated values
// it may hold.
type LDAPAllowedField struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// LDAPSettings is what LDAP Auth stores beside the access token policy. The bind DN, bind
// password and CA certificate are encrypted under the organization's data key.
type LDAPSettings struct {
	URL                    string
	SearchBase             string
	SearchFilter           string
	EncryptedBindDN        []byte
	EncryptedBindPass      []byte
	EncryptedCACertificate []byte
	// AllowedFields restricts nothing when nil.
	AllowedFields []LDAPAllowedField
	TemplateID    *uuid.UUID
	Lockout       mi.LockoutPolicyRecord
}

type LDAPAuthRecord struct {
	mi.AuthMethodConfigRecord
	LDAPSettings
}

// LDAPAuth is an identity's LDAP Auth config: the directory it binds to, the attributes a user
// must carry, and its lockout.
type LDAPAuth struct {
	rec LDAPAuthRecord
}

func NewLDAPAuth(identityID string, policy mi.AccessTokenPolicy, s *LDAPSettings, now time.Time) *LDAPAuth {
	return &LDAPAuth{rec: LDAPAuthRecord{AuthMethodConfigRecord: newBase(identityID, policy, now), LDAPSettings: *s}}
}

func RestoreLDAPAuth(rec *LDAPAuthRecord) *LDAPAuth { return &LDAPAuth{rec: *rec} }

func (a *LDAPAuth) Record() LDAPAuthRecord {
	rec := a.rec
	rec.AllowedFields = slices.Clone(rec.AllowedFields)
	return rec
}
func (a *LDAPAuth) ID() string                      { return a.rec.ID }
func (a *LDAPAuth) IdentityID() string              { return a.rec.IdentityID }
func (a *LDAPAuth) Policy() mi.AccessTokenPolicy    { return mi.RestoreAccessTokenPolicy(a.rec.Policy) }
func (a *LDAPAuth) LockoutPolicy() mi.LockoutPolicy { return mi.RestoreLockoutPolicy(a.rec.Lockout) }
func (a *LDAPAuth) URL() string                     { return a.rec.URL }
func (a *LDAPAuth) SearchBase() string              { return a.rec.SearchBase }
func (a *LDAPAuth) SearchFilter() string            { return a.rec.SearchFilter }
func (a *LDAPAuth) TemplateID() *uuid.UUID          { return a.rec.TemplateID }
func (a *LDAPAuth) EncryptedBindDN() []byte         { return a.rec.EncryptedBindDN }
func (a *LDAPAuth) EncryptedBindPass() []byte       { return a.rec.EncryptedBindPass }
func (a *LDAPAuth) EncryptedCACertificate() []byte  { return a.rec.EncryptedCACertificate }

var nonSlugChars = regexp.MustCompile(`[^a-z0-9]+`)

// LDAPLockoutSlug names the lockout counter of one username, so one user's wrong passwords do not
// lock out the others. The slug is part of a Redis key pods of the previous release also use.
func LDAPLockoutSlug(username string) string {
	return strings.Trim(nonSlugChars.ReplaceAllString(strings.ToLower(strings.TrimSpace(username)), "-"), "-")
}

// AssertMayMoveTo refuses a move to another URL without a new bind password: the stored one
// cannot be read back for a different server. templateName is set when a template supplies
// the connection.
func (a *LDAPAuth) AssertMayMoveTo(url, bindPass string, templateName *string) error {
	next := strings.TrimSpace(url)
	if next == "" || next == strings.TrimSpace(a.rec.URL) || bindPass != "" {
		return nil
	}
	if templateName != nil {
		return errutil.BadRequest("LDAP auth template '%s' has no bind password stored, so it cannot move this identity to a different LDAP URL. Add a bind password to the template first.", *templateName)
	}
	return errutil.BadRequest("Changing the LDAP URL requires supplying bindPass, because the stored bind password cannot be read back. Send the bind password for the new server with this change.")
}

var whitespace = regexp.MustCompile(`\s`)

// UserRefusal is why the directory entry may not log in, or "". Only single-valued string
// attributes match: a multi-valued one never does.
func (a *LDAPAuth) UserRefusal(user map[string]any) string {
	for _, field := range a.rec.AllowedFields {
		key := strings.TrimSpace(field.Key)
		actual, isText := user[key].(string)
		if user[key] == nil || (isText && actual == "") {
			return "Invalid request. Missing field " + key + " on user."
		}
		if !isText || !slices.Contains(strings.Split(whitespace.ReplaceAllString(field.Value, ""), ","), actual) {
			return "Invalid request. User field '" + key + "' does not match required fields."
		}
	}
	return ""
}

// LDAPChanges is a partial update: a nil field (or empty credential) keeps its value. TemplateID
// is always written, so an update that names no template unlinks the one the config had.
type LDAPChanges struct {
	URL, SearchBase, SearchFilter *string
	EncryptedBindDN               []byte
	EncryptedBindPass             []byte
	EncryptedCACertificate        []byte
	// AllowedFields replaces the list when non-nil.
	AllowedFields []LDAPAllowedField
	TemplateID    *uuid.UUID

	LockoutEnabled             *bool
	LockoutThreshold           *int
	LockoutDurationSeconds     *int
	LockoutCounterResetSeconds *int
}

func (a *LDAPAuth) Update(c *LDAPChanges, policy mi.AccessTokenPolicy) {
	a.rec.URL = keep(a.rec.URL, c.URL)
	a.rec.SearchBase = keep(a.rec.SearchBase, c.SearchBase)
	a.rec.SearchFilter = keep(a.rec.SearchFilter, c.SearchFilter)
	if c.EncryptedBindDN != nil {
		a.rec.EncryptedBindDN = c.EncryptedBindDN
	}
	if c.EncryptedBindPass != nil {
		a.rec.EncryptedBindPass = c.EncryptedBindPass
	}
	if c.EncryptedCACertificate != nil {
		a.rec.EncryptedCACertificate = c.EncryptedCACertificate
	}
	if c.AllowedFields != nil {
		a.rec.AllowedFields = slices.Clone(c.AllowedFields)
	}
	a.rec.TemplateID = c.TemplateID
	if c.LockoutEnabled != nil {
		a.rec.Lockout.Enabled = *c.LockoutEnabled
	}
	if c.LockoutThreshold != nil {
		a.rec.Lockout.Threshold = int64(*c.LockoutThreshold)
	}
	if c.LockoutDurationSeconds != nil {
		a.rec.Lockout.DurationSeconds = int64(*c.LockoutDurationSeconds)
	}
	if c.LockoutCounterResetSeconds != nil {
		a.rec.Lockout.CounterResetSeconds = int64(*c.LockoutCounterResetSeconds)
	}
	a.rec.Policy = policy.Record()
}
