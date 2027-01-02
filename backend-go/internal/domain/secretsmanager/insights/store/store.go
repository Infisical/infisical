// Package store reads what the insights dashboards count. Every table it reads belongs to another
// domain; the queries mirror the TypeScript DAL functions the insights service calls.
package store

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/insights/models"
)

// Store is every read the insights service makes.
type Store interface {
	FindProject(ctx context.Context, projectID string) (*models.Project, error)
	// FindOrgSecretValueTracking reports whether the org exists and has org-wide value tracking on.
	FindOrgSecretValueTracking(ctx context.Context, orgID string) (found, enabled bool, err error)
	FindUsers(ctx context.Context, ids []string) ([]models.User, error)

	FindRotationsDue(ctx context.Context, projectID string, start, end time.Time) ([]models.Rotation, error)
	FindRotations(ctx context.Context, projectID string) ([]models.Rotation, error)
	FindRemindersDue(ctx context.Context, projectID string, start, end time.Time) ([]models.Reminder, error)
	// FolderPaths maps each live folder of the project to its path ("/" for an environment root).
	FolderPaths(ctx context.Context, projectID string, folderIDs []string) (map[string]string, error)

	FindStaleSecrets(ctx context.Context, projectID string, before time.Time, offset, limit int) ([]models.StaleSecret, error)
	CountStaleSecrets(ctx context.Context, projectID string, before time.Time) (int, error)
	FindDuplicateGroups(ctx context.Context, projectID string) ([]models.DuplicateGroup, error)
	FindOrgDuplicateGroups(ctx context.Context, orgID string) ([]models.DuplicateGroup, error)
	FindSecretsByOrgDigest(ctx context.Context, orgID, digest string, limit int) ([]models.ValueMatch, error)

	CountSecrets(ctx context.Context, projectID string) (int, error)
	CountFolders(ctx context.Context, projectID string) (int, error)
	CountDynamicSecrets(ctx context.Context, projectID string) (int, error)
	CountRotations(ctx context.Context, projectID string) (int, error)
	CountHoneyTokens(ctx context.Context, projectID string) (int, error)

	CountActiveLeases(ctx context.Context, orgID string) (int, error)
	CountProjectUsers(ctx context.Context, orgID string) (int, error)
	CountProjectIdentities(ctx context.Context, orgID string) (int, error)
	// FindProjectWarnings ranks every live Secret Manager v3 project, most severe first; onlyWithIssues
	// leaves out projects scoring zero.
	FindProjectWarnings(ctx context.Context, orgID string, staleBefore time.Time, offset, limit int, onlyWithIssues bool) (models.ProjectWarnings, error)
	FindSecretCreationsByWeek(ctx context.Context, orgID string, from, before time.Time) ([]models.WeekCount, error)
	CountSecretCreations(ctx context.Context, orgID string, from time.Time) (int, error)

	// CountProjectEventsByDateAndActor and CountProjectEventsByActor read the Postgres audit log.
	CountProjectEventsByDateAndActor(ctx context.Context, q EventQuery) ([]models.EventCount, error)
	CountProjectEventsByActor(ctx context.Context, q EventQuery) ([]models.EventCount, error)
}

// EventQuery selects a project's audit log events of some types in [Start, End).
type EventQuery struct {
	OrgID      string
	ProjectID  string
	EventTypes []string
	Start      time.Time
	End        time.Time
}
