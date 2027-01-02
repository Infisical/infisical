package service

import (
	"context"
	"strconv"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/domain/platform/group/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type GroupDeletePermission interface {
	AssertGroupDelete(ctx context.Context, actor *auth.Identity) error
	AssertDeleteBoundary(ctx context.Context, actor *auth.Identity, groupRoles []string) error
}

type GroupDeletePlan interface {
	AllowsGroups(ctx context.Context, orgID uuid.UUID) bool
}

type GroupDeleteEffects interface {
	EmitGroupRemoval(ctx context.Context, tx *pgtx.Tx, groupID, orgID uuid.UUID, unlinked bool, members []models.GroupActor) error
	RecordGroupRemoval(ctx context.Context, actor *auth.Identity, group *models.OrgGroup, unlinked bool)
}

type GroupDeleteDeps struct {
	Permission GroupDeletePermission
	Plan       GroupDeletePlan
	Tx         pgtx.Runner[store.Store]
	Effects    GroupDeleteEffects
	Cleanup    GroupDeleteCleanup
}

type GroupDeleteCleanup interface {
	CleanupGroupRemoval(ctx context.Context, tx *pgtx.Tx, groupID, orgID uuid.UUID, unlinked bool, members []models.GroupActor) error
}

func (s *Service) DeleteGroup(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.OrgGroup, error) {
	deps := s.deps.GroupDelete
	if err := deps.Permission.AssertGroupDelete(ctx, actor); err != nil {
		return nil, err
	}
	if !deps.Plan.AllowsGroups(ctx, actor.OrgID) {
		return nil, errutil.BadRequest("Failed to delete group due to plan restriction. Upgrade plan to delete group.")
	}
	group, roles, err := s.deps.Store.FindOrgGroupWithRoles(ctx, actor.OrgID, id)
	if err != nil {
		return nil, err
	}
	if group == nil {
		return nil, errutil.NotFound("Cannot find group with ID %s", id)
	}
	if err := deps.Permission.AssertDeleteBoundary(ctx, actor, roles); err != nil {
		return nil, err
	}

	unlink := !group.IsOwnedBy(actor.OrgID)
	var identitiesLosingAccess []uuid.UUID
	err = deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, tx *pgtx.Tx) error {
		if !unlink {
			names, err := st.ListOrgLinks(ctx, id, actor.OrgID)
			if err != nil {
				return err
			}
			if len(names) > 0 {
				for i, name := range names {
					names[i] = strconv.Quote(name)
				}
				return errutil.BadRequest("Cannot delete this group because it is linked by sub-organizations. Unlink it from these sub-organizations first: %s.", strings.Join(names, ", "))
			}
		}
		members, err := st.ListGroupActors(ctx, id)
		if err != nil {
			return err
		}
		if err := deps.Effects.EmitGroupRemoval(ctx, tx, id, actor.OrgID, unlink, members); err != nil {
			return err
		}
		if !unlink {
			deleted, err := st.DeleteOwnedGroup(ctx, id, actor.OrgID)
			if err == nil && !deleted {
				return errutil.NotFound("Cannot find group with ID %s", id)
			}
			if err != nil {
				return err
			}
			return deps.Cleanup.CleanupGroupRemoval(ctx, tx, id, actor.OrgID, false, members)
		}
		if err := st.DeleteOrgGroupMemberships(ctx, id, actor.OrgID); err != nil {
			return err
		}
		if err := deps.Cleanup.CleanupGroupRemoval(ctx, tx, id, actor.OrgID, true, members); err != nil {
			return err
		}
		var identities []uuid.UUID
		for _, member := range members {
			if member.Identity {
				identities = append(identities, member.ID)
			}
		}
		identitiesLosingAccess, err = st.FilterIdentitiesWithoutOrgAccess(ctx, actor.OrgID, identities)
		return err
	})
	if err != nil {
		return nil, err
	}
	for _, identityID := range identitiesLosingAccess {
		if err := s.deps.IdentityWrite.Effects.BumpRevocationVersion(ctx, identityID); err != nil {
			return nil, err
		}
	}
	s.deps.IdentityWrite.Effects.EmitIdentityUsage(ctx, actor.OrgID)
	deps.Effects.RecordGroupRemoval(ctx, actor, group, unlink)
	return group, nil
}
