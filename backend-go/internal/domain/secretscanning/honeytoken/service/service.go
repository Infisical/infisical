// Package service serves honey tokens.
// Spec: backend/src/ee/services/honey-token/honey-token-service.ts.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/honeytoken/models"
	"github.com/infisical/api/internal/domain/secretscanning/honeytoken/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Action is an action on the project's honey-tokens permission subject.
type Action string

const (
	ActionRead            Action = "read"
	ActionReadCredentials Action = "read-credentials"
	ActionCreate          Action = "create"
	ActionEdit            Action = "edit"
	ActionReset           Action = "reset"
	ActionRevoke          Action = "revoke"
)

type Permission interface {
	// AssertHoneyTokens checks the actor's secrets-manager permission; nil fields check the action anywhere in the project.
	AssertHoneyTokens(ctx context.Context, actor *auth.Identity, projectID string, action Action, fields map[string]any) error
}

type Plan interface {
	// HoneyTokenPlan reports whether the organization's plan has honey tokens, and its cap (nil when uncapped).
	HoneyTokenPlan(ctx context.Context, orgID uuid.UUID) (enabled bool, limit *int)
}

type Deps struct {
	Store      store.Store
	Permission Permission
	Plan       Plan
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

type Limits struct {
	Used  int
	Limit *int
}

// Limits counts the actor's whole organization, though the permission is checked on one project, as TS does.
func (s *Service) Limits(ctx context.Context, actor *auth.Identity, projectID string) (*Limits, error) {
	if err := s.deps.Permission.AssertHoneyTokens(ctx, actor, projectID, ActionRead, nil); err != nil {
		return nil, err
	}
	enabled, limit := s.deps.Plan.HoneyTokenPlan(ctx, actor.OrgID)
	if !enabled {
		return nil, errutil.BadRequest("Failed to access honey token limits due to plan restriction. Upgrade plan to use honey tokens.")
	}
	used, err := s.deps.Store.CountLiveByOrg(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	return &Limits{Used: used, Limit: limit}, nil
}

// access loads a live token and checks action at its folder.
func (s *Service) access(ctx context.Context, actor *auth.Identity, id uuid.UUID, action Action) (*models.HoneyToken, error) {
	ht, err := s.deps.Store.FindLive(ctx, id)
	if err != nil {
		return nil, err
	}
	if ht == nil {
		return nil, errutil.NotFound("Honey token with ID %q not found", id)
	}
	loc, err := s.deps.Store.FolderLocation(ctx, ht.ProjectID, ht.FolderID)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertHoneyTokens(ctx, actor, ht.ProjectID, action, loc.PermissionFields()); err != nil {
		return nil, err
	}
	return ht, nil
}

type Details struct {
	HoneyToken *models.HoneyToken
	// OpenEvents counts the events since the last reset.
	OpenEvents int
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*Details, error) {
	ht, err := s.access(ctx, actor, id, ActionRead)
	if err != nil {
		return nil, err
	}
	open, err := s.deps.Store.CountEvents(ctx, id, ht.LastResetAt)
	if err != nil {
		return nil, err
	}
	return &Details{HoneyToken: ht, OpenEvents: open}, nil
}

type EventPage struct {
	Events     []models.Event
	TotalCount int
}

// Events lists the events since the last reset.
func (s *Service) Events(ctx context.Context, actor *auth.Identity, id uuid.UUID, offset, limit int) (*EventPage, error) {
	ht, err := s.access(ctx, actor, id, ActionRead)
	if err != nil {
		return nil, err
	}
	events, err := s.deps.Store.ListEvents(ctx, id, ht.LastResetAt, offset, limit)
	if err != nil {
		return nil, err
	}
	total, err := s.deps.Store.CountEvents(ctx, id, ht.LastResetAt)
	if err != nil {
		return nil, err
	}
	return &EventPage{Events: events, TotalCount: total}, nil
}
