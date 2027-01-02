package service

import (
	"context"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/domain/platform/useraccount/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// InstanceEntitlements is the instance license, which decides whether admins can be granted.
type InstanceEntitlements interface {
	InstanceEntitlements() *licensemodels.InstanceEntitlements
}

type ServerAdminDeps struct {
	Store   store.Store
	License InstanceEntitlements
}

// ServerAdmins manages who administers the instance. The instance must keep one server admin.
type ServerAdmins struct{ deps *ServerAdminDeps }

func NewServerAdmins(deps *ServerAdminDeps) *ServerAdmins { return &ServerAdmins{deps: deps} }

func (s *ServerAdmins) ListUsers(ctx context.Context, filter store.ServerAdminUserFilter) ([]*models.User, int, error) {
	return s.deps.Store.ListForServerAdmin(ctx, filter)
}

// Grant makes the user a server admin; an unknown user is ignored.
func (s *ServerAdmins) Grant(ctx context.Context, userID string) error {
	entitlements := s.deps.License.InstanceEntitlements()
	if entitlements == nil || !entitlements.Has(licensemodels.InstanceFeatureInstanceUserManagement) {
		return errutil.BadRequest("Failed to grant server admin access to user due to plan restriction. Upgrade to Infisical's Pro plan.")
	}
	user, err := s.deps.Store.FindByID(ctx, userID, pgtx.Primary)
	if err != nil || user == nil {
		return err
	}
	user.GrantServerAdmin()
	_, err = s.deps.Store.SaveServerAdmin(ctx, user)
	return err
}

func (s *ServerAdmins) Revoke(ctx context.Context, userID string) (*models.User, error) {
	user, err := s.deps.Store.FindByID(ctx, userID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return nil, errutil.NotFound("User not found").WithName("User")
	}
	if user.IsServerAdmin() {
		count, err := s.deps.Store.CountServerAdmins(ctx, pgtx.Primary)
		if err != nil {
			return nil, err
		}
		if count == 1 {
			return nil, errutil.BadRequest("Cannot remove the only server admin on this instance. Add another server admin to remove status for this user.")
		}
	}
	user.RevokeServerAdmin()
	return s.deps.Store.SaveServerAdmin(ctx, user)
}
