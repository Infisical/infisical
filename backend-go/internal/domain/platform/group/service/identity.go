package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type IdentityWritePermission interface {
	AssertGroupEdit(ctx context.Context, actor *auth.Identity) error
	AssertCanAddIdentity(ctx context.Context, actor *auth.Identity, groupRoles []string) error
}

type IdentityGroupWriter interface {
	AddIdentity(ctx context.Context, group *models.OrgGroup, rootOrgID, identityID uuid.UUID) (bool, error)
}

type IdentityWriteEffects interface {
	EmitIdentityUsage(ctx context.Context, orgID uuid.UUID)
	BumpRevocationVersion(ctx context.Context, identityID uuid.UUID) error
	RecordIdentityAdded(ctx context.Context, actor *auth.Identity, group *models.OrgGroup, identityID uuid.UUID)
}

type IdentityWriteDeps struct {
	Permission IdentityWritePermission
	Members    IdentityGroupWriter
	Effects    IdentityWriteEffects
}

func (s *Service) AddMachineIdentity(ctx context.Context, actor *auth.Identity, groupID, identityID uuid.UUID) error {
	deps := s.deps.IdentityWrite
	if err := deps.Permission.AssertGroupEdit(ctx, actor); err != nil {
		return err
	}
	group, roles, err := s.deps.Store.FindOrgGroupWithRoles(ctx, actor.OrgID, groupID)
	if err != nil {
		return err
	}
	if group == nil {
		return errutil.NotFound("Failed to find group with ID %s", groupID)
	}
	if !group.IsOwnedBy(actor.OrgID) {
		return errutil.Forbidden("Group '%s' is owned by a parent organization. Its members must be managed from that organization.", group.Slug)
	}
	if err := deps.Permission.AssertCanAddIdentity(ctx, actor, roles); err != nil {
		return err
	}
	hasIdentity, err := s.deps.Store.HasDirectOrgIdentity(ctx, group.OwnerOrgID, identityID)
	if err != nil {
		return err
	}
	if !hasIdentity {
		return errutil.NotFound("Identity with id %s is not part of the organization", identityID)
	}
	rootOrgID := actor.RootOrgID
	if rootOrgID == uuid.Nil {
		rootOrgID = actor.OrgID
	}
	added, err := deps.Members.AddIdentity(ctx, group, rootOrgID, identityID)
	if err != nil {
		return err
	}
	if !added {
		return errutil.BadRequest("Identity is already part of the group %s", group.Slug)
	}
	effects := deps.Effects
	effects.EmitIdentityUsage(ctx, group.OwnerOrgID)
	changesAccess, err := s.deps.Store.ChangesIdentityOrgAccess(ctx, group.ID, identityID)
	if err != nil {
		return err
	}
	if changesAccess {
		if err := effects.BumpRevocationVersion(ctx, identityID); err != nil {
			return err
		}
	}
	effects.RecordIdentityAdded(ctx, actor, group, identityID)
	return nil
}
