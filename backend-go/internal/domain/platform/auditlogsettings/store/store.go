// Package store reads and writes audit_log_settings, plus the two facts recording needs from
// tables other units own.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/auditlogsettings/models"
)

// Organization is what the settings need to know about an organization.
type Organization struct {
	UsesNewPrivilegeSystem bool
}

// Project is what recording and the settings routes need to know about a project.
type Project struct {
	OrgID                  string
	Name                   string
	AuditLogsRetentionDays *int
}

type Store interface {
	// FindOverrides returns an empty set when the scope has no rows.
	FindOverrides(ctx context.Context, scope models.Scope) (models.Overrides, error)
	// ReplaceOverrides is two statements; run it in a transaction, under LockScope.
	ReplaceOverrides(ctx context.Context, scope models.Scope, overrides models.Overrides) error
	// LockScope serializes updates of one scope until the transaction ends.
	LockScope(ctx context.Context, scope models.Scope) error
	FindOrganization(ctx context.Context, orgID string) (*Organization, error)
	FindProject(ctx context.Context, projectID string) (*Project, error)
	// SetProjectRetention sets how long a project keeps its logs; nil follows the plan.
	SetProjectRetention(ctx context.Context, projectID string, days *int) error
}
