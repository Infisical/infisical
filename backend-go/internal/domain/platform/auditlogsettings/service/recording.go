package service

import (
	"context"
	"log/slog"

	"github.com/infisical/api/internal/domain/platform/auditlogsettings/models"
	"github.com/infisical/api/internal/domain/platform/auditlogsettings/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
)

// RecordingPlan answers how long the organization's plan keeps audit logs; nil is forever.
type RecordingPlan interface {
	AuditLogsRetentionDays(ctx context.Context, orgID string) (*int, error)
}

type RecordingDeps struct {
	Store store.Store
	Cache Cache
	Plan  RecordingPlan
}

// Recording answers what recording an event needs to know (auditlog.ConfigSource).
type Recording struct {
	deps  *RecordingDeps
	cache settingsCache
}

func NewRecording(logger *slog.Logger, deps *RecordingDeps) *Recording {
	return &Recording{deps: deps, cache: newSettingsCache(logger, deps.Cache)}
}

// InvalidateOrg drops the organization's cached settings, for when its privilege system changes.
func (s *Recording) InvalidateOrg(ctx context.Context, orgID string) {
	s.cache.invalidate(ctx, models.Scope{OrgID: orgID})
}

// RecordingSettings are the switches recording applies to an event of the organization, or of the
// project when projectID is set. A project's own set decides alone, even when it is empty. It
// returns nil, and logs, when the settings cannot be read or the organization does not exist:
// recording then keeps every event rather than lose one.
func (s *Recording) RecordingSettings(ctx context.Context, orgID, projectID string) (*auditlog.RecordingSettings, error) {
	settings, err := s.loadRecordingSettings(ctx, orgID, projectID)
	if err != nil {
		s.cache.logger.WarnContext(ctx, "audit-log-settings: failed to load settings, recording all events",
			slog.String("orgId", orgID), slog.String("projectId", projectID), slog.Any("error", err))
		return nil, nil
	}
	return settings, nil
}

func (s *Recording) loadRecordingSettings(ctx context.Context, orgID, projectID string) (*auditlog.RecordingSettings, error) {
	var org cachedOrg
	hit, err := s.cache.read(ctx, orgCacheKey(orgID), &org)
	if err != nil {
		return nil, err
	}
	if !hit {
		organization, err := s.deps.Store.FindOrganization(ctx, orgID)
		if err != nil || organization == nil {
			return nil, err
		}
		overrides, err := s.deps.Store.FindOverrides(ctx, models.Scope{OrgID: orgID})
		if err != nil {
			return nil, err
		}
		org = cachedOrg{Overrides: overrides.Saved(), ShouldUseNewPrivilegeSystem: organization.UsesNewPrivilegeSystem}
		s.cache.write(ctx, orgCacheKey(orgID), org)
	}
	effective := models.RestoreOverrides(org.Overrides)

	if projectID != "" {
		var saved map[auditlog.EventClass]bool
		hit, err := s.cache.read(ctx, projectCacheKey(orgID, projectID), &saved)
		if err != nil {
			return nil, err
		}
		if hit {
			effective = models.RestoreOverrides(saved)
		} else {
			effective, err = s.deps.Store.FindOverrides(ctx, models.Scope{OrgID: orgID, ProjectID: projectID})
			if err != nil {
				return nil, err
			}
			s.cache.write(ctx, projectCacheKey(orgID, projectID), effective.Saved())
		}
	}
	return &auditlog.RecordingSettings{
		UsesNewPrivilegeSystem: org.ShouldUseNewPrivilegeSystem,
		EventClasses:           effective.Switches(),
	}, nil
}

func (s *Recording) PlanRetentionDays(ctx context.Context, orgID string) (*int, error) {
	return s.deps.Plan.AuditLogsRetentionDays(ctx, orgID)
}

func (s *Recording) Project(ctx context.Context, projectID string) (*auditlog.ProjectConfig, error) {
	project, err := s.deps.Store.FindProject(ctx, projectID)
	if err != nil || project == nil {
		return nil, err
	}
	return &auditlog.ProjectConfig{OrgID: project.OrgID, Name: project.Name, RetentionDays: project.AuditLogsRetentionDays}, nil
}
