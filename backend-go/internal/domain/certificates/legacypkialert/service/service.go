// Package service holds the deprecated PKI alert use cases behind /api/v1/pki/alerts.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/legacypkialert/models"
	"github.com/infisical/api/internal/domain/certificates/legacypkialert/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type Action string

const (
	ActionRead   Action = "read"
	ActionCreate Action = "create"
	ActionEdit   Action = "edit"
	ActionDelete Action = "delete"
)

type Permission interface {
	AssertProject(ctx context.Context, actor *auth.Identity, projectID string, action Action) error
}

// Collections answers which project a PKI collection belongs to; nil when it does not exist.
type Collections interface {
	ProjectOf(ctx context.Context, collectionID uuid.UUID) (*string, error)
}

type Deps struct {
	Store       store.Store
	Permission  Permission
	Collections Collections
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

func (s *Service) assertCollectionIn(ctx context.Context, collectionID uuid.UUID, projectID string) error {
	owner, err := s.deps.Collections.ProjectOf(ctx, collectionID)
	if err != nil {
		return err
	}
	if owner == nil {
		return errutil.NotFound("PKI collection with ID '%s' not found", collectionID)
	}
	if *owner != projectID {
		return errutil.Forbidden("PKI collection does not belong to the specified project.")
	}
	return nil
}

type CreateInput struct {
	ProjectID       string
	CollectionID    uuid.UUID
	Name            string
	AlertBeforeDays int
	Emails          []string
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*models.Alert, error) {
	if err := s.deps.Permission.AssertProject(ctx, actor, in.ProjectID, ActionCreate); err != nil {
		return nil, err
	}
	if err := s.assertCollectionIn(ctx, in.CollectionID, in.ProjectID); err != nil {
		return nil, err
	}
	return s.deps.Store.Create(ctx, models.Alert{
		ProjectID: in.ProjectID, CollectionID: in.CollectionID, Name: in.Name,
		AlertBeforeDays: in.AlertBeforeDays, RecipientEmails: models.JoinRecipients(in.Emails),
	})
}

func (s *Service) find(ctx context.Context, actor *auth.Identity, id uuid.UUID, action Action) (*models.Alert, error) {
	alert, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if alert == nil {
		return nil, errutil.NotFound("Alert with ID '%s' not found", id)
	}
	if err := s.deps.Permission.AssertProject(ctx, actor, alert.ProjectID, action); err != nil {
		return nil, err
	}
	return alert, nil
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Alert, error) {
	return s.find(ctx, actor, id, ActionRead)
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, id uuid.UUID, c models.Changes) (*models.Alert, error) {
	alert, err := s.find(ctx, actor, id, ActionEdit)
	if err != nil {
		return nil, err
	}
	if c.CollectionID != nil {
		if err := s.assertCollectionIn(ctx, *c.CollectionID, alert.ProjectID); err != nil {
			return nil, err
		}
	}
	updated, err := s.deps.Store.Update(ctx, id, c)
	if err != nil {
		return nil, err
	}
	if updated == nil {
		return nil, errutil.NotFound("Alert with ID '%s' not found", id)
	}
	return updated, nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Alert, error) {
	if _, err := s.find(ctx, actor, id, ActionDelete); err != nil {
		return nil, err
	}
	deleted, err := s.deps.Store.Delete(ctx, id)
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, errutil.NotFound("Alert with ID '%s' not found", id)
	}
	return deleted, nil
}
