// Package models holds a Certificate Manager project's certificate cleanup configuration: whether expired
// certificates are deleted, how long after expiry, and what the last cleanup run did.
package models

import (
	"time"

	"github.com/google/uuid"
)

const (
	MinRetentionDays     = 1
	MaxRetentionDays     = 30
	DefaultRetentionDays = 3
)

type Record struct {
	ID                       uuid.UUID
	ProjectID                string
	IsEnabled                bool
	PostExpiryRetentionDays  int
	SkipCertsWithActiveSyncs bool
	LastRunStatus            *string
	LastRunAt                *time.Time
	LastRunCertsDeleted      int
	LastRunMessage           *string
	CreatedAt, UpdatedAt     time.Time
}

type Config struct{ r Record }

func RestoreConfig(r Record) *Config { return &Config{r: r} }

// Settings is a change to the configuration; a nil field keeps the current value.
type Settings struct {
	IsEnabled                *bool
	PostExpiryRetentionDays  *int
	SkipCertsWithActiveSyncs *bool
}

// NewConfig is the configuration a project gets on its first update: cleanup off, three days of retention,
// certificates with active syncs kept.
func NewConfig(projectID string, s Settings) *Config {
	c := &Config{r: Record{
		ID: uuid.New(), ProjectID: projectID, PostExpiryRetentionDays: DefaultRetentionDays, SkipCertsWithActiveSyncs: true,
	}}
	c.Apply(s)
	return c
}

func (c *Config) Apply(s Settings) {
	if s.IsEnabled != nil {
		c.r.IsEnabled = *s.IsEnabled
	}
	if s.PostExpiryRetentionDays != nil {
		c.r.PostExpiryRetentionDays = *s.PostExpiryRetentionDays
	}
	if s.SkipCertsWithActiveSyncs != nil {
		c.r.SkipCertsWithActiveSyncs = *s.SkipCertsWithActiveSyncs
	}
}

func (c *Config) Record() Record { return c.r }
