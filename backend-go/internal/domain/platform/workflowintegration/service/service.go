// Package service lists an organization's chat app installs and looks them up for products that
// keep an integration ID in their own settings.
// Spec: backend/src/domains/platform/workflow-integrations/ce/services/workflow-integration.
package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type SettingsAction string

const (
	SettingsRead   SettingsAction = "read"
	SettingsCreate SettingsAction = "create"
	SettingsEdit   SettingsAction = "edit"
	SettingsDelete SettingsAction = "delete"
)

// Permission checks the actor's organization permission on the Settings subject: integrations
// have no subject of their own. An empty orgID means the actor's organization.
type Permission interface {
	AssertSettings(ctx context.Context, actor *auth.Identity, action SettingsAction, orgID string) error
}

type Deps struct {
	Store      store.Store
	Permission Permission
}

type Service struct{ deps *Deps }

func New(deps *Deps) *Service { return &Service{deps: deps} }

// ListByOrg is every integration in the actor's organization, any provider or status. Needs Settings Read.
func (s *Service) ListByOrg(ctx context.Context, actor *auth.Identity) ([]*models.WorkflowIntegration, error) {
	if err := s.deps.Permission.AssertSettings(ctx, actor, SettingsRead, ""); err != nil {
		return nil, err
	}
	return s.deps.Store.ListByOrg(ctx, actor.OrgID.String(), store.Filter{})
}

// FindInOrg returns nil when the ID is not an integration of this organization (of this provider,
// when given), so another organization's ID reads as missing.
func (s *Service) FindInOrg(ctx context.Context, orgID, id string, provider models.Provider, from pgtx.ReadFrom) (*models.WorkflowIntegration, error) {
	integration, err := s.deps.Store.FindByID(ctx, id, from)
	if err != nil || integration == nil || !integration.BelongsTo(orgID, provider) {
		return nil, err
	}
	return integration, nil
}

// ListInOrg is the organization's integrations among ids; IDs of other organizations or of nothing are left out.
func (s *Service) ListInOrg(ctx context.Context, orgID string, ids []string) ([]*models.WorkflowIntegration, error) {
	if len(ids) == 0 {
		return []*models.WorkflowIntegration{}, nil
	}
	integrations, err := s.deps.Store.ListByIDs(ctx, ids)
	if err != nil {
		return nil, err
	}
	inOrg := make([]*models.WorkflowIntegration, 0, len(integrations))
	for _, integration := range integrations {
		if integration.BelongsTo(orgID, "") {
			inOrg = append(inOrg, integration)
		}
	}
	return inOrg, nil
}

// FindByID is any organization's integration (of this provider, when given). Only for a caller
// whose API answers another organization's integration differently from a missing one; everything
// else uses FindInOrg.
func (s *Service) FindByID(ctx context.Context, id string, provider models.Provider) (*models.WorkflowIntegration, error) {
	integration, err := s.deps.Store.FindByID(ctx, id, pgtx.Replica)
	if err != nil || integration == nil || (provider != "" && !integration.IsProvider(provider)) {
		return nil, err
	}
	return integration, nil
}
