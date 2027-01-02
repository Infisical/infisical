package service

import (
	"context"
	"fmt"
	"log/slog"

	"github.com/google/uuid"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/trustedip/models"
	"github.com/infisical/api/internal/domain/platform/trustedip/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type Permissions interface {
	AssertTrustedIPs(ctx context.Context, actor *auth.Identity, projectID, action string) error
}

type Projects interface {
	FindProjectOrg(ctx context.Context, projectID string) (uuid.UUID, error)
}

type Plans interface {
	GetPlan(context.Context, string) *license.Plan
	GetResourceLimits(context.Context, string) license.ResourceLimits
}

type Deps struct {
	Store       store.Store
	Permissions Permissions
	Projects    Projects
	Plans       Plans
}

type Service struct{ deps *Deps }

func New(_ context.Context, _ *slog.Logger, deps *Deps) *Service { return &Service{deps: deps} }

func (s *Service) List(ctx context.Context, actor *auth.Identity, projectID string) ([]models.Entry, error) {
	if err := s.deps.Permissions.AssertTrustedIPs(ctx, actor, projectID, "read"); err != nil {
		return nil, err
	}
	return s.deps.Store.List(ctx, projectID)
}

func (s *Service) authorizeWrite(ctx context.Context, actor *auth.Identity, projectID string) (uuid.UUID, error) {
	if err := s.deps.Permissions.AssertTrustedIPs(ctx, actor, projectID, "create"); err != nil {
		return uuid.Nil, err
	}
	orgID, err := s.deps.Projects.FindProjectOrg(ctx, projectID)
	if err != nil {
		return uuid.Nil, err
	}
	return orgID, s.deps.Plans.GetPlan(ctx, orgID.String()).AssertWithMessage(license.FeatureIpAllowlisting,
		"Failed to add IP access range due to plan restriction. Upgrade plan to add IP access range.")
}

func (s *Service) Add(ctx context.Context, actor *auth.Identity, projectID, ip, comment string, active bool) (*models.Entry, error) {
	orgID, err := s.authorizeWrite(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	address, err := models.ParseAddress(ip)
	if err != nil {
		return nil, err
	}

	limits := s.deps.Plans.GetResourceLimits(ctx, orgID.String())
	if limits.Max(license.ResourceTrustedIpsPerProject) != nil {
		used, err := s.deps.Store.Count(ctx, projectID)
		if err != nil {
			return nil, err
		}
		if err := limits.AssertWithin(license.ResourceTrustedIpsPerProject, used, 1, func(max int) string {
			return fmt.Sprintf("This project already has the maximum of %d trusted IP entries. Delete entries you no longer use before adding another.", max)
		}); err != nil {
			return nil, err
		}
	}
	return s.deps.Store.Create(ctx, projectID, address, comment, active)
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, projectID, id, ip, comment string) (*models.Entry, error) {
	if _, err := s.authorizeWrite(ctx, actor, projectID); err != nil {
		return nil, err
	}
	address, err := models.ParseAddress(ip)
	if err != nil {
		return nil, err
	}
	return mutationResult(s.deps.Store.Update(ctx, projectID, id, address, comment))
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, projectID, id string) (*models.Entry, error) {
	if _, err := s.authorizeWrite(ctx, actor, projectID); err != nil {
		return nil, err
	}
	return mutationResult(s.deps.Store.Delete(ctx, projectID, id))
}

func mutationResult(row *models.Entry, err error) (*models.Entry, error) {
	if err == nil && row == nil {
		return nil, errutil.InternalServer("Trusted IP entry was not returned")
	}
	return row, err
}
