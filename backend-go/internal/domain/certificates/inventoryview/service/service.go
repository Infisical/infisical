// Package service lists and manages saved certificate inventory views. A view scoped to a PKI application is
// authorized by the application's permissions, a project-wide one by the project's.
package service

import (
	"context"
	"errors"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/inventoryview/models"
	"github.com/infisical/api/internal/domain/certificates/inventoryview/store"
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

// ProjectPermission asserts the action on the project's certificate-inventory-views subject.
type ProjectPermission interface {
	AssertInventoryViews(ctx context.Context, actor *auth.Identity, projectID string, action Action) error
}

// Applications asserts the action on an application's certificate-inventory-views subject and names applications.
type Applications interface {
	AssertInventoryViews(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID, action Action) error
	Name(ctx context.Context, applicationID uuid.UUID) (*string, error)
}

type Deps struct {
	Store        store.Store
	Permission   ProjectPermission
	Applications Applications
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

// Saved is a view with the name of the application it is scoped to, if any.
type Saved struct {
	View            *models.View
	ApplicationName *string
}

func (s *Service) assert(ctx context.Context, actor *auth.Identity, projectID string, applicationID *uuid.UUID, action Action) error {
	if applicationID != nil {
		return s.deps.Applications.AssertInventoryViews(ctx, actor, projectID, *applicationID, action)
	}
	return s.deps.Permission.AssertInventoryViews(ctx, actor, projectID, action)
}

func (s *Service) saved(ctx context.Context, v *models.View) (*Saved, error) {
	out := &Saved{View: v}
	if app := v.ApplicationID(); app != nil {
		name, err := s.deps.Applications.Name(ctx, *app)
		if err != nil {
			return nil, err
		}
		out.ApplicationName = name
	}
	return out, nil
}

// List returns the shared views of the scope and the actor's own unshared ones, by name.
func (s *Service) List(ctx context.Context, actor *auth.Identity, projectID string, applicationID *uuid.UUID) (shared, own []*models.View, err error) {
	if err := s.assert(ctx, actor, projectID, applicationID, ActionRead); err != nil {
		return nil, nil, err
	}
	views, err := s.deps.Store.ListVisible(ctx, projectID, actor.ActorID, applicationID)
	if err != nil {
		return nil, nil, err
	}
	shared, own = []*models.View{}, []*models.View{}
	for _, v := range views {
		if v.IsShared() {
			shared = append(shared, v)
		} else {
			own = append(own, v)
		}
	}
	return shared, own, nil
}

type CreateInput struct {
	ProjectID     string
	ApplicationID *uuid.UUID
	Name          string
	Filters       models.Filters
	Columns       []byte
	IsShared      bool
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*Saved, error) {
	if err := s.assert(ctx, actor, in.ProjectID, in.ApplicationID, ActionCreate); err != nil {
		return nil, err
	}
	v, err := models.NewView(in.ProjectID, in.ApplicationID, in.Name, in.Filters, in.Columns, actor.ActorID, in.IsShared)
	if err != nil {
		return nil, err
	}
	created, err := s.deps.Store.Create(ctx, v)
	if errors.Is(err, store.ErrDuplicateName) {
		return nil, models.DuplicateNameError(in.IsShared)
	}
	if err != nil {
		return nil, err
	}
	return s.saved(ctx, created)
}

func (s *Service) find(ctx context.Context, projectID string, id uuid.UUID) (*models.View, error) {
	v, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if v == nil || !v.BelongsTo(projectID) {
		return nil, errutil.NotFound("View not found")
	}
	return v, nil
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID, c models.Change) (*Saved, error) {
	v, err := s.find(ctx, projectID, id)
	if err != nil {
		return nil, err
	}
	if err := s.assert(ctx, actor, projectID, v.ApplicationID(), ActionEdit); err != nil {
		return nil, err
	}
	if err := v.Edit(actor.ActorID, c); err != nil {
		return nil, err
	}
	updated, err := s.deps.Store.Update(ctx, v)
	if errors.Is(err, store.ErrDuplicateName) {
		return nil, models.DuplicateNameError(c.IsShared != nil && *c.IsShared)
	}
	if err != nil {
		return nil, err
	}
	if updated == nil {
		return nil, errutil.NotFound("View not found")
	}
	return s.saved(ctx, updated)
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID) (*Saved, error) {
	v, err := s.find(ctx, projectID, id)
	if err != nil {
		return nil, err
	}
	if err := s.assert(ctx, actor, projectID, v.ApplicationID(), ActionDelete); err != nil {
		return nil, err
	}
	if err := v.AssertDeletableBy(actor.ActorID); err != nil {
		return nil, err
	}
	if err := s.deps.Store.Delete(ctx, id); err != nil {
		return nil, err
	}
	return s.saved(ctx, v)
}
