package service

import (
	"context"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// UpdateAuditLogsRetention is the dedicated retention route. Unlike the same field on Update, the
// TS service refuses any value over the plan with one message and does not refuse Cloud instances.
func (s *Service) UpdateAuditLogsRetention(ctx context.Context, actor *auth.Identity, id string, days int) (*projectmodels.Project, error) {
	w := s.deps.Writes
	p, err := s.liveProject(ctx, id)
	if err != nil {
		return nil, err
	}
	rules, err := w.Permission.ProjectRules(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	if err := rules.Assert("edit", "audit-logs", nil); err != nil {
		return nil, err
	}
	plan := w.Plan.Plan(ctx, p.OrgID())
	if max := plan.AuditLogsRetentionDays(); !plan.Has(license.FeatureAuditLogs) || (max != nil && days > *max) {
		return nil, errutil.BadRequest("Failed to update audit logs retention due to plan limit reached. Upgrade plan to increase.")
	}
	updated, err := w.Updates.UpdateProject(ctx, id, &projectmodels.Update{AuditLogsRetentionDays: &days})
	if err == nil && updated == nil {
		err = errutil.NotFound("Project with ID '%s' not found", id)
	}
	return updated, err
}
