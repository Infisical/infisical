package service

import (
	"context"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/orgmembership/models"
	"github.com/infisical/api/internal/domain/platform/orgmembership/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Permissions interface {
	GetOrgPermission(context.Context, *auth.Identity, uuid.UUID, orgpermission.ActionScope) (*orgpermission.Permission, error)
	HeldRolePermissions(context.Context, uuid.UUID, []string) ([]orgpermission.RolePermission, error)
}

type Groups interface {
	FindOwnedByOrg(context.Context, uuid.UUID, uuid.UUID) (*ac.Group, error)
}

type Deps struct {
	Store       store.Store
	Tx          pgtx.Runner[store.Store]
	Permissions Permissions
	Groups      Groups
}

type Service struct{ deps *Deps }

func New(_ context.Context, _ *slog.Logger, deps *Deps) *Service { return &Service{deps: deps} }

func (s *Service) FindUser(ctx context.Context, id uuid.UUID) (*models.UserView, error) {
	return s.deps.Store.FindUser(ctx, id)
}

func (s *Service) UnlinkGroup(ctx context.Context, actor *auth.Identity, groupID uuid.UUID) (*models.GroupLink, string, error) {
	orgID, rootID := actor.OrgID, actor.RootOrgID
	permission, err := s.deps.Permissions.GetOrgPermission(ctx, actor, orgID, orgpermission.ScopeChildOrganization)
	if err != nil {
		return nil, "", err
	}
	action, subject := orgpermission.GroupActionDelete, orgpermission.SubjectGroups
	if err := permission.Assert(action, subject, nil); err != nil {
		return nil, "", err
	}
	group, err := s.deps.Groups.FindOwnedByOrg(ctx, orgID, groupID)
	if err != nil {
		return nil, "", err
	}
	if group == nil {
		group, err = s.deps.Groups.FindOwnedByOrg(ctx, rootID, groupID)
		if err != nil {
			return nil, "", err
		}
	}
	if group == nil {
		return nil, "", errutil.NotFound("Group with ID '%s' not found", groupID)
	}
	level := orgpermission.Level{OrgID: orgID, RootOrgID: rootID}
	if err := level.AssertGroupIsUnlinkable(group.OrgID(), group.Name()); err != nil {
		return nil, "", err
	}
	rootActor := *actor
	rootActor.OrgID = rootID
	rootPermission, err := s.deps.Permissions.GetOrgPermission(ctx, &rootActor, rootID, orgpermission.ScopeAny)
	if err != nil {
		return nil, "", err
	}
	if err := rootPermission.Assert(orgpermission.SubOrgActionLinkGroup, orgpermission.SubjectSubOrganization, nil); err != nil {
		return nil, "", err
	}
	link, err := s.deps.Store.FindGroupLink(ctx, orgID, groupID)
	if err != nil {
		return nil, "", err
	}
	now := time.Now()
	var slugs []string
	if link != nil {
		slugs = link.BoundedRoleSlugs(now)
	}
	held, err := s.deps.Permissions.HeldRolePermissions(ctx, orgID, slugs)
	if err != nil {
		return nil, "", err
	}
	bounds := make([]casl.RolePermission, 0, len(held))
	for _, role := range held {
		bounds = append(bounds, casl.RolePermission{RoleSlug: role.Slug, Permission: role.Permission})
	}
	if err := permission.AssertOutranks(casl.BoundsCheck{Actions: []string{action}, Subject: subject,
		Message: "Failed to remove a more privileged group from the organization"}, bounds); err != nil {
		return nil, "", err
	}
	if link == nil {
		return nil, "", noLink()
	}
	var deleted *models.GroupLink
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		if err := st.LockGroup(ctx, groupID); err != nil {
			return err
		}
		current, err := st.FindGroupLink(ctx, orgID, groupID)
		if err != nil {
			return err
		}
		if current == nil || current.ID() != link.ID() {
			return noLink()
		}
		if !slices.Equal(current.BoundedRoleSlugs(now), slugs) {
			return errutil.Conflict("Group membership changed")
		}
		policies, err := st.ListApproverPolicies(ctx, orgID, groupID)
		if err != nil {
			return err
		}
		if len(policies) > 0 {
			noun := "policy"
			if len(policies) > 1 {
				noun = "policies"
			}
			return errutil.BadRequest("Cannot remove group from organization: group is an approver in access approval %s: %s", noun, strings.Join(policies, ", "))
		}
		needed, err := st.NeedsLegacyCleanup(ctx, orgID, groupID)
		if err != nil {
			return err
		}
		if needed {
			return errutil.NotImplemented("Group unlink requires organization access cleanup")
		}
		deleted, err = st.DeleteGroupLink(ctx, orgID, groupID, current.ID(), current.Record().UpdatedAt)
		if err == nil && deleted == nil {
			return noLink()
		}
		return err
	})
	if err != nil {
		return nil, "", err
	}
	return deleted, group.Name(), nil
}

func noLink() error { return errutil.BadRequest("Group doesn't have membership") }
