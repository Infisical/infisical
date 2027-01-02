// Package service holds the audit log recording settings: which event classes an organization or
// project records. It is also where recording reads them from (RecordingSettings), through a
// cache shared with the TypeScript backend.
// Spec: backend/src/domains/platform/audit-log-storage/ee/services/{audit-log-settings,audit-recording-settings}.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/auditlogsettings/models"
	"github.com/infisical/api/internal/domain/platform/auditlogsettings/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is what an actor does to audit log settings.
type Action string

const (
	ActionRead Action = "read"
	ActionEdit Action = "edit"
)

// Permission asserts the actor's access to the AuditLogs subject.
type Permission interface {
	AssertOrg(ctx context.Context, actor *auth.Identity, action Action) error
	AssertProject(ctx context.Context, actor *auth.Identity, projectID string, action Action) error
}

// Plan answers whether the organization's plan includes audit logs.
type Plan interface {
	IncludesAuditLogs(ctx context.Context, orgID string) (bool, error)
}

// Cache is the key store the effective settings are cached in.
type Cache interface {
	GetItem(ctx context.Context, key string) (string, error)
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
	DeleteItem(ctx context.Context, key string) (int64, error)
}

type Deps struct {
	Store      store.Store
	Runner     pgtx.Runner[store.Store]
	Cache      Cache
	Permission Permission
	Plan       Plan
}

type Service struct {
	deps  *Deps
	cache settingsCache
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, cache: newSettingsCache(logger, deps.Cache)}
}

// View is a scope's settings as the API shows them.
type View struct {
	EventClasses           []models.ClassSetting
	UsesNewPrivilegeSystem bool
}

const planRefusal = "Audit log settings can only be changed on a plan that includes audit logs. Upgrade your plan to continue."

func (s *Service) OrgSettings(ctx context.Context, actor *auth.Identity) (*View, error) {
	if err := s.deps.Permission.AssertOrg(ctx, actor, ActionRead); err != nil {
		return nil, err
	}
	return s.view(ctx, models.Scope{OrgID: actor.OrgID.String()})
}

func (s *Service) UpdateOrgSettings(ctx context.Context, actor *auth.Identity, settings []models.ClassSetting) (*View, error) {
	if err := s.deps.Permission.AssertOrg(ctx, actor, ActionEdit); err != nil {
		return nil, err
	}
	return s.replace(ctx, models.Scope{OrgID: actor.OrgID.String()}, settings)
}

func (s *Service) ProjectSettings(ctx context.Context, actor *auth.Identity, projectID string) (*View, error) {
	if err := s.deps.Permission.AssertProject(ctx, actor, projectID, ActionRead); err != nil {
		return nil, err
	}
	if err := s.requireProject(ctx, projectID); err != nil {
		return nil, err
	}
	return s.view(ctx, models.Scope{OrgID: actor.OrgID.String(), ProjectID: projectID})
}

func (s *Service) UpdateProjectSettings(ctx context.Context, actor *auth.Identity, projectID string, settings []models.ClassSetting) (*View, error) {
	if err := s.deps.Permission.AssertProject(ctx, actor, projectID, ActionEdit); err != nil {
		return nil, err
	}
	if err := s.requireProject(ctx, projectID); err != nil {
		return nil, err
	}
	return s.replace(ctx, models.Scope{OrgID: actor.OrgID.String(), ProjectID: projectID}, settings)
}

func (s *Service) requireProject(ctx context.Context, projectID string) error {
	project, err := s.deps.Store.FindProject(ctx, projectID)
	if err != nil {
		return err
	}
	if project == nil {
		return errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	return nil
}

func (s *Service) usesNewPrivilegeSystem(ctx context.Context, orgID string) (bool, error) {
	org, err := s.deps.Store.FindOrganization(ctx, orgID)
	if err != nil {
		return false, err
	}
	return org != nil && org.UsesNewPrivilegeSystem, nil
}

func (s *Service) view(ctx context.Context, scope models.Scope) (*View, error) {
	overrides, err := s.deps.Store.FindOverrides(ctx, scope)
	if err != nil {
		return nil, err
	}
	usesNew, err := s.usesNewPrivilegeSystem(ctx, scope.OrgID)
	if err != nil {
		return nil, err
	}
	return &View{EventClasses: overrides.Settings(), UsesNewPrivilegeSystem: usesNew}, nil
}

func (s *Service) replace(ctx context.Context, scope models.Scope, settings []models.ClassSetting) (*View, error) {
	included, err := s.deps.Plan.IncludesAuditLogs(ctx, scope.OrgID)
	if err != nil {
		return nil, err
	}
	if !included {
		return nil, errutil.BadRequest(planRefusal)
	}
	usesNew, err := s.usesNewPrivilegeSystem(ctx, scope.OrgID)
	if err != nil {
		return nil, err
	}
	overrides, err := models.NewOverrides(settings, usesNew)
	if err != nil {
		return nil, err
	}
	err = s.deps.Runner.Run(ctx, func(ctx context.Context, stores store.Store, tx *pgtx.Tx) error {
		if err := stores.LockScope(ctx, scope); err != nil {
			return err
		}
		if err := stores.ReplaceOverrides(ctx, scope, overrides); err != nil {
			return err
		}
		tx.AfterCommit(func(ctx context.Context) { s.cache.invalidate(ctx, scope) })
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &View{EventClasses: overrides.Settings(), UsesNewPrivilegeSystem: usesNew}, nil
}
