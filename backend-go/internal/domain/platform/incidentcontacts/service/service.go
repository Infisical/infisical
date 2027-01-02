// Package service holds the rules for an organization's incident contacts. Only a root organization
// manages them; a sub-organization can read its own.
package service

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/incidentcontacts/models"
	"github.com/infisical/api/internal/domain/platform/incidentcontacts/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type Action string

const (
	ActionRead   Action = "read"
	ActionCreate Action = "create"
	ActionDelete Action = "delete"
)

// Permission checks the actor's org permission on incident contacts (Organizations). A write is
// refused inside a sub-organization.
type Permission interface {
	AssertIncidentContacts(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, action Action) error
}

// Limits reads the plan's cap on incident contacts across a root organization and its
// sub-organizations (License). Nil means no cap.
type Limits interface {
	MaxIncidentContactsPerOrg(ctx context.Context, rootOrgID uuid.UUID) (*int, error)
}

type Deps struct {
	Store      store.Store
	Permission Permission
	Limits     Limits
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "incident-contacts")), deps: deps}
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) ([]*models.Contact, error) {
	if err := s.deps.Permission.AssertIncidentContacts(ctx, actor, orgID, ActionRead); err != nil {
		return nil, err
	}
	return s.deps.Store.ListByOrg(ctx, orgID)
}

// Create adds an address. Each write is one statement, so there is no transaction.
func (s *Service) Create(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, email string) (*models.Contact, error) {
	if err := s.deps.Permission.AssertIncidentContacts(ctx, actor, orgID, ActionCreate); err != nil {
		return nil, err
	}
	contact, err := models.New(orgID, email, time.Now())
	if err != nil {
		return nil, err
	}
	limit, err := s.deps.Limits.MaxIncidentContactsPerOrg(ctx, actor.RootOrgID)
	if err != nil {
		return nil, err
	}
	if limit != nil {
		used, err := s.deps.Store.CountInOrgTree(ctx, actor.RootOrgID)
		if err != nil {
			return nil, err
		}
		if used+1 > *limit {
			return nil, errutil.BadRequest("%s", fmt.Sprintf(
				"Your organization and its sub-organizations already have the maximum of %d incident contacts. Delete contacts you no longer need before adding another.", *limit)).
				WithName("ResourceLimitExceeded").
				WithDetails(map[string]any{"limit": "incidentContactsPerOrg", "max": *limit, "used": used, "adding": 1})
		}
	}
	existing, err := s.deps.Store.FindByEmail(ctx, orgID, contact.Email())
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return nil, errutil.BadRequest("Incident contact already exists").WithName("Incident contact exist")
	}
	return s.deps.Store.Insert(ctx, contact)
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, incidentContactID string) (*models.Contact, error) {
	if err := s.deps.Permission.AssertIncidentContacts(ctx, actor, orgID, ActionDelete); err != nil {
		return nil, err
	}
	notFound := errutil.NotFound("Incident contact with ID '%s' not found", incidentContactID)
	id, err := uuid.Parse(incidentContactID)
	if err != nil {
		return nil, notFound
	}
	deleted, err := s.deps.Store.Delete(ctx, orgID, id)
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, notFound
	}
	return deleted, nil
}
