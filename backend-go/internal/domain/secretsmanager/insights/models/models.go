// Package models holds the read-only shapes the insights dashboards are built from. They carry no
// rules of their own: every value is a count or a row the store reads from another domain's tables.
package models

import "time"

// StaleSecretThreshold is how long a secret may go unchanged before the summary reports it as stale.
const StaleSecretThreshold = 90 * 24 * time.Hour

// Rotation is a secret rotation with the location of its secrets.
type Rotation struct {
	ID                    string
	Name                  string
	Type                  string
	NextRotationAt        *time.Time
	EnvironmentSlug       string
	FolderID              string
	SecretPath            string
	SecretKeys            []string
	RotationInterval      int
	RotationStatus        string
	IsAutoRotationEnabled bool
}

// RotationStatusFailed is the rotation status of a rotation whose last attempt failed.
const RotationStatusFailed = "failed"

// Reminder is a secret reminder due in a date range.
type Reminder struct {
	ID               string
	SecretID         *string
	SecretKey        string
	NextReminderDate time.Time
	Message          *string
	RepeatDays       *int
	FolderID         string
	EnvironmentSlug  string
}

// StaleSecret is a shared secret not updated since the stale threshold.
type StaleSecret struct {
	Key             string
	UpdatedAt       time.Time
	FolderID        string
	EnvironmentSlug string
}

// DuplicateSecret is one secret of a group sharing a value digest.
type DuplicateSecret struct {
	Key             string
	FolderID        string
	EncryptedValue  []byte
	EnvironmentSlug string
	EnvironmentName string
	ProjectID       string
	ProjectName     string
}

// DuplicateGroup is every secret sharing one value digest.
type DuplicateGroup struct {
	Secrets []DuplicateSecret
}

// ValueMatch is a secret whose org-wide value digest matched a searched value.
type ValueMatch struct {
	ID              string
	Key             string
	FolderID        string
	EnvironmentSlug string
	EnvironmentName string
	ProjectID       string
	ProjectName     string
}

// ProjectWarning is one project of the org-wide project warnings list.
type ProjectWarning struct {
	ProjectID         string
	ProjectName       string
	ProjectSlug       string
	TotalSecrets      int
	SeverityScore     int
	DuplicatedSecrets *int
	StaleSecrets      int
	FailedRotations   int
	FailedSyncs       int
	OrphanedLeases    int
}

// ProjectWarnings is a page of project warnings with the totals over every project.
type ProjectWarnings struct {
	Projects           []ProjectWarning
	TotalProjects      int
	ProjectsWithIssues int
}

// WeekCount is how many static secrets were created in the UTC week starting on WeekStart (YYYY-MM-DD).
type WeekCount struct {
	WeekStart string
	Count     int
}

// EventCount is how many audit log events one actor produced, optionally on one UTC date.
type EventCount struct {
	Date          string
	Actor         string
	ActorMetadata map[string]any
	Count         int
}

// ProjectCounts are the resource counts of the project dashboard. HoneyTokenCount is nil when
// honey tokens are not on the plan or the caller cannot read them.
type ProjectCounts struct {
	SecretCount         int
	FolderCount         int
	DynamicSecretCount  int
	SecretRotationCount int
	HoneyTokenCount     *int
}

// Project is what the insights checks need to know about a project.
type Project struct {
	ID                      string
	OrgID                   string
	Type                    string
	Version                 int
	SecretBlindIndexEnabled bool
}

// SupportsInsights reports whether the project is a Secret Manager v3 project, the only kind the
// project dashboards can read.
func (p Project) SupportsInsights() bool {
	return p.Type == "secret-manager" && p.Version == 3
}

// User is the name shown for a user actor.
type User struct {
	ID        string
	FirstName *string
	LastName  *string
	Email     *string
	Username  string
}
