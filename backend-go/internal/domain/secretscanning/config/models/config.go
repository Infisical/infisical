// Package models describes a project's Secret Scanning config: the infisical-scan.toml every scan of the
// project runs with.
package models

import (
	"time"

	"github.com/google/uuid"
)

// Config is a stored config. A project without one scans with the scanner's defaults.
type Config struct {
	ID        uuid.UUID
	ProjectID string
	Content   *string
	CreatedAt time.Time
	UpdatedAt time.Time
}

// HasContent reports whether the scanner needs to read content as a config file; an empty config is the default.
func HasContent(content *string) bool { return content != nil && *content != "" }
