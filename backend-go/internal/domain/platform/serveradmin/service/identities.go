package service

import (
	"context"
	"slices"

	icmodels "github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	mimodels "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/errutil"
)

type IdentityDirectory interface {
	Search(ctx context.Context, term string, offset, limit int) ([]*mimodels.Identity, int, error)
	Find(ctx context.Context, identityID string) (*mimodels.Identity, error)
}

type InstanceAdminIdentities interface {
	GetSettings(ctx context.Context) (*icmodels.Settings, error)
	RevokeAdminIdentity(ctx context.Context, identityID string) error
}

// Identities is the instance admin console's view of machine identities: every one on the instance, and
// which of them hold instance admin access.
type Identities struct {
	directory IdentityDirectory
	admins    InstanceAdminIdentities
}

func NewIdentities(directory IdentityDirectory, admins InstanceAdminIdentities) *Identities {
	return &Identities{directory: directory, admins: admins}
}

type AdminConsoleIdentity struct {
	ID, Name        string
	IsInstanceAdmin bool
}

func (s *Identities) Search(ctx context.Context, term string, offset, limit int) ([]AdminConsoleIdentity, int, error) {
	found, total, err := s.directory.Search(ctx, term, offset, limit)
	if err != nil {
		return nil, 0, err
	}
	settings, err := s.admins.GetSettings(ctx)
	if err != nil {
		return nil, 0, err
	}
	identities := make([]AdminConsoleIdentity, len(found))
	for i, identity := range found {
		identities[i] = AdminConsoleIdentity{
			ID: identity.ID(), Name: identity.Name(), IsInstanceAdmin: slices.Contains(settings.AdminIdentityIDs, identity.ID()),
		}
	}
	return identities, total, nil
}

func (s *Identities) RevokeSuperAdminAccess(ctx context.Context, identityID string) (*AdminConsoleIdentity, error) {
	identity, err := s.directory.Find(ctx, identityID)
	if err != nil {
		return nil, err
	}
	if identity == nil {
		return nil, errutil.NotFound("Identity not found").WithName("Identity")
	}
	if err := s.admins.RevokeAdminIdentity(ctx, identityID); err != nil {
		return nil, err
	}
	return &AdminConsoleIdentity{ID: identity.ID(), Name: identity.Name()}, nil
}
