// Package service lists, counts and triages a project's Secret Scanning findings.
// Spec: the finding methods of backend/src/ee/services/secret-scanning-v2/secret-scanning-v2-service.ts.
package service

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/finding/models"
	"github.com/infisical/api/internal/domain/secretscanning/finding/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is a project permission action on the secret-scanning-findings subject.
type Action string

const (
	ActionRead   Action = "read-findings"
	ActionUpdate Action = "update-findings"
)

type Permission interface {
	AssertFindings(ctx context.Context, actor *auth.Identity, projectID string, action Action) error
}

type Plan interface {
	HasSecretScanning(ctx context.Context, orgID string) bool
}

// Projects picks the Secret Scanning project a request acts on from its projectId input and the UI's cookie.
type Projects interface {
	RequestProjectID(ctx context.Context, actor *auth.Identity, explicit, cookie string) (string, error)
}

type Deps struct {
	Store      store.Store
	Tx         pgtx.Runner[store.Store]
	Permission Permission
	Plan       Plan
	Projects   Projects
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "secret-scanning-finding")), deps: deps}
}

// ProjectRef is how a request names its project: the projectId input, else the UI's cookie.
type ProjectRef struct {
	Explicit string
	Cookie   string
}

const planRestriction = "Failed to update Secret Scanning Findings due to plan restriction. Upgrade plan to enable Secret Scanning."

// Reading findings doesn't check the plan, so an organization that downgrades can still see what was found.
func (s *Service) readableProject(ctx context.Context, actor *auth.Identity, ref ProjectRef) (string, error) {
	projectID, err := s.deps.Projects.RequestProjectID(ctx, actor, ref.Explicit, ref.Cookie)
	if err != nil {
		return "", err
	}
	if err := s.deps.Permission.AssertFindings(ctx, actor, projectID, ActionRead); err != nil {
		return "", err
	}
	return projectID, nil
}

func (s *Service) UnresolvedCount(ctx context.Context, actor *auth.Identity, ref ProjectRef) (string, int, error) {
	projectID, err := s.readableProject(ctx, actor, ref)
	if err != nil {
		return "", 0, err
	}
	n, err := s.deps.Store.CountByProjectID(ctx, projectID, models.StatusUnresolved)
	return projectID, n, err
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, ref ProjectRef, filter models.ListFilter) (string, []models.FindingDetails, int, error) {
	projectID, err := s.readableProject(ctx, actor, ref)
	if err != nil {
		return "", nil, 0, err
	}
	found, total, err := s.deps.Store.ListByProjectID(ctx, projectID, filter)
	return projectID, found, total, err
}

func notFound(findingID string) error {
	return errutil.NotFound("%s", fmt.Sprintf("Could not find Secret Scanning Finding with ID %q", findingID))
}

func (s *Service) findWithPermission(ctx context.Context, actor *auth.Identity, findingID string, action Action) (*models.FindingDetails, error) {
	id, err := uuid.Parse(findingID)
	if err != nil {
		return nil, notFound(findingID)
	}
	finding, err := s.deps.Store.FindByIDWithDetails(ctx, id)
	if err != nil {
		return nil, err
	}
	if finding == nil {
		return nil, notFound(findingID)
	}
	if err := s.deps.Permission.AssertFindings(ctx, actor, finding.ProjectID, action); err != nil {
		return nil, err
	}
	return finding, nil
}

func (s *Service) ListLocations(ctx context.Context, actor *auth.Identity, findingID string, filter models.LocationFilter) (*models.FindingDetails, []models.Location, int, error) {
	finding, err := s.findWithPermission(ctx, actor, findingID, ActionRead)
	if err != nil {
		return nil, nil, 0, err
	}
	locations, total, err := s.deps.Store.ListLocations(ctx, finding.ID, filter)
	return finding, locations, total, err
}

// Updated is a triaged finding. PreviousStatus is set only when the triage changed its status.
type Updated struct {
	Finding        *models.FindingDetails
	ProjectID      string
	PreviousStatus *string
}

// Update triages a finding, found by its id or (for ids saved before findings had locations) a location id.
func (s *Service) Update(ctx context.Context, actor *auth.Identity, findingID string, triage models.Triage) (*Updated, error) {
	if !s.deps.Plan.HasSecretScanning(ctx, actor.OrgID.String()) {
		return nil, errutil.BadRequest(planRestriction)
	}
	finding, err := s.findWithPermission(ctx, actor, findingID, ActionUpdate)
	if err != nil {
		return nil, err
	}
	var triagedBy *uuid.UUID
	if actor.Actor == auth.ActorTypeUser {
		triagedBy = &actor.ActorID
	}
	out := &Updated{ProjectID: finding.ProjectID}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, tx store.Store, _ *pgtx.Tx) error {
		current, err := tx.FindByIDOrLocationIDForUpdate(ctx, finding.ID)
		if err != nil {
			return err
		}
		if current == nil {
			return notFound(findingID)
		}
		patch, isStatusChange := models.PatchFor(current, triage, time.Now(), triagedBy)
		if err := tx.Update(ctx, current.ID, patch); err != nil {
			return err
		}
		if isStatusChange {
			previous := current.Status
			out.PreviousStatus = &previous
		}
		// read back in the same transaction: a replica may not have the write yet
		out.Finding, err = tx.FindByIDWithDetails(ctx, current.ID)
		return err
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}
