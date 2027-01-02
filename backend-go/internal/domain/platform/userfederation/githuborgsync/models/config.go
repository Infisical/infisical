// Package models holds an org's GitHub organization sync config.
package models

import (
	"time"

	"github.com/google/uuid"
)

// Record is a github_org_sync_configs row.
type Record struct {
	ID                            uuid.UUID
	OrgID                         uuid.UUID
	GithubOrgName                 string
	IsActive                      *bool
	EncryptedGithubOrgAccessToken []byte
	CreatedAt                     time.Time
	UpdatedAt                     time.Time
}

// Config syncs the teams of one GitHub organization into the org's groups when members sign in
// with GitHub. One per org.
type Config struct {
	rec Record
}

// New builds a config. encryptedAccessToken is the token encrypted under the org's data key, nil
// when the admin set none.
func New(orgID uuid.UUID, githubOrgName string, isActive bool, encryptedAccessToken []byte, now time.Time) *Config {
	return &Config{rec: Record{
		ID: uuid.New(), OrgID: orgID, GithubOrgName: githubOrgName, IsActive: &isActive,
		EncryptedGithubOrgAccessToken: encryptedAccessToken, CreatedAt: now, UpdatedAt: now,
	}}
}

// Restore trusts stored data; only stores call it.
func Restore(rec Record) *Config { return &Config{rec: rec} }

func (c *Config) ID() uuid.UUID                { return c.rec.ID }
func (c *Config) OrgID() uuid.UUID             { return c.rec.OrgID }
func (c *Config) GithubOrgName() string        { return c.rec.GithubOrgName }
func (c *Config) IsSyncEnabled() bool          { return c.rec.IsActive != nil && *c.rec.IsActive }
func (c *Config) EncryptedAccessToken() []byte { return c.rec.EncryptedGithubOrgAccessToken }
func (c *Config) Record() Record               { return c.rec }

// Patch is what an admin changes. An empty name or token keeps the current one; a nil IsActive
// keeps the current state.
type Patch struct {
	GithubOrgName        string
	IsActive             *bool
	EncryptedAccessToken []byte
}

// Reconfigure applies the patch and reports whether the organization or token changed, in which
// case the caller must check the token can read that organization before saving.
func (c *Config) Reconfigure(patch Patch) (mustVerifyAccess bool) {
	if patch.GithubOrgName != "" {
		c.rec.GithubOrgName = patch.GithubOrgName
		mustVerifyAccess = true
	}
	if len(patch.EncryptedAccessToken) > 0 {
		c.rec.EncryptedGithubOrgAccessToken = patch.EncryptedAccessToken
		mustVerifyAccess = true
	}
	if patch.IsActive != nil {
		c.rec.IsActive = patch.IsActive
	}
	return mustVerifyAccess
}
