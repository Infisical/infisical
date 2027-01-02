// Package service holds the external migration use cases.
package service

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/platform/externalmigration/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// OrgRoles reports whether the actor holds an org role, after resolving the actor's org permission
// (which refuses non-members).
type OrgRoles interface {
	IsOrgAdmin(ctx context.Context, actor *auth.Identity) (bool, error)
}

type Deps struct {
	OrgRoles OrgRoles
	Doppler  DopplerConnections
	// HTTP is an egress policy client; DopplerURL is DopplerAPIURL outside tests.
	HTTP       *http.Client
	DopplerURL string
}

type Service struct{ deps *Deps }

func New(deps *Deps) *Service { return &Service{deps: deps} }

// HasCustomVaultMigration tells an org admin whether their organization has a custom Vault import.
func (s *Service) HasCustomVaultMigration(ctx context.Context, actor *auth.Identity, provider models.Provider) (bool, error) {
	isAdmin, err := s.deps.OrgRoles.IsOrgAdmin(ctx, actor)
	if err != nil {
		return false, err
	}
	if !isAdmin {
		return false, errutil.Forbidden("Only admins can check custom migration status")
	}
	if provider != models.ProviderVault {
		return false, errutil.BadRequest("Invalid provider. Vault is the only supported provider for custom migrations.")
	}
	return models.HasCustomVaultMigration(actor.OrgID.String()), nil
}
