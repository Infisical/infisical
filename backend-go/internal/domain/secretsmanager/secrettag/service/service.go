// Package service holds the secret tag business rules.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secrettag/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrettag/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Action is a project permission action on the Tags subject.
type Action string

const (
	ActionRead   Action = "read"
	ActionCreate Action = "create"
	ActionEdit   Action = "edit"
	ActionDelete Action = "delete"
)

// Permission is what this service needs from the permission engine.
type Permission interface {
	// AssertTags returns a Forbidden error unless actor may perform action on the project's tags.
	AssertTags(ctx context.Context, actor *auth.Identity, projectID string, action Action) error
}

// Limits reports plan limits; a nil max means unlimited.
type Limits interface {
	MaxTagsPerProject(ctx context.Context, orgID uuid.UUID) (*int, error)
}

// SecretCache is invalidated when a tag shown on cached secrets changes.
type SecretCache interface {
	InvalidateProject(ctx context.Context, projectID string) error
}

type Deps struct {
	Store       store.Store
	Permission  Permission
	Limits      Limits
	SecretCache SecretCache
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "secret-tag")), deps: deps}
}

type CreateInput struct {
	ProjectID string
	Slug      string
	Color     string
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*models.Tag, error) {
	if err := s.deps.Permission.AssertTags(ctx, actor, in.ProjectID, ActionCreate); err != nil {
		return nil, err
	}
	if err := models.ValidateSlug(in.Slug); err != nil {
		return nil, err
	}
	existing, err := s.deps.Store.FindBySlug(ctx, in.ProjectID, in.Slug)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return nil, errutil.BadRequest("Tag already exists")
	}

	maxTags, err := s.deps.Limits.MaxTagsPerProject(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	if maxTags != nil {
		used, err := s.deps.Store.CountByProject(ctx, in.ProjectID)
		if err != nil {
			return nil, err
		}
		if used+1 > *maxTags {
			return nil, errutil.BadRequest(
				"Project already has the maximum of %d tags. Delete tags you no longer use before creating another.", *maxTags).
				WithName("ResourceLimitExceeded").
				WithDetails(map[string]any{"limit": "tagsPerProject", "max": *maxTags, "used": used, "adding": 1})
		}
	}

	actorID := actor.ActorID
	return s.deps.Store.Create(ctx, &models.Tag{
		ProjectID: in.ProjectID, Slug: in.Slug, Color: &in.Color,
		CreatedBy: &actorID, CreatedByActorType: string(actor.Actor),
	})
}

type UpdateInput struct {
	ID    uuid.UUID
	Slug  *string
	Color *string
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, in UpdateInput) (*models.Tag, error) {
	tag, err := s.mustFind(ctx, in.ID)
	if err != nil {
		return nil, err
	}
	if in.Slug != nil {
		if err := models.ValidateSlug(*in.Slug); err != nil {
			return nil, err
		}
		existing, err := s.deps.Store.FindBySlug(ctx, tag.ProjectID, *in.Slug)
		if err != nil {
			return nil, err
		}
		if existing != nil && existing.ID != tag.ID {
			return nil, errutil.BadRequest("Tag already exists")
		}
	}
	if err := s.deps.Permission.AssertTags(ctx, actor, tag.ProjectID, ActionEdit); err != nil {
		return nil, err
	}
	updated, err := s.deps.Store.Update(ctx, tag.ID, models.Patch{Slug: in.Slug, Color: in.Color})
	if err != nil {
		return nil, err
	}
	if err := s.deps.SecretCache.InvalidateProject(ctx, tag.ProjectID); err != nil {
		return nil, err
	}
	return updated, nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Tag, error) {
	tag, err := s.mustFind(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertTags(ctx, actor, tag.ProjectID, ActionDelete); err != nil {
		return nil, err
	}
	deleted, err := s.deps.Store.Delete(ctx, tag.ID)
	if err != nil {
		return nil, err
	}
	if err := s.deps.SecretCache.InvalidateProject(ctx, tag.ProjectID); err != nil {
		return nil, err
	}
	return deleted, nil
}

func (s *Service) GetByID(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Tag, error) {
	tag, err := s.mustFind(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertTags(ctx, actor, tag.ProjectID, ActionRead); err != nil {
		return nil, err
	}
	return tag, nil
}

func (s *Service) GetBySlug(ctx context.Context, actor *auth.Identity, projectID, slug string) (*models.Tag, error) {
	tag, err := s.deps.Store.FindBySlug(ctx, projectID, slug)
	if err != nil {
		return nil, err
	}
	if tag == nil {
		return nil, errutil.NotFound("Tag with slug '%s' not found", slug)
	}
	if err := s.deps.Permission.AssertTags(ctx, actor, tag.ProjectID, ActionRead); err != nil {
		return nil, err
	}
	return tag, nil
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, projectID string) ([]*models.Tag, error) {
	if err := s.deps.Permission.AssertTags(ctx, actor, projectID, ActionRead); err != nil {
		return nil, err
	}
	return s.deps.Store.ListByProject(ctx, projectID)
}

func (s *Service) mustFind(ctx context.Context, id uuid.UUID) (*models.Tag, error) {
	tag, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if tag == nil {
		return nil, errutil.NotFound("Tag with ID '%s' not found", id)
	}
	return tag, nil
}
