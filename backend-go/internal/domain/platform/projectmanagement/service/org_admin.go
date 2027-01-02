package service

import (
	"context"
	"math"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type OrgProjectReader interface {
	ListOrgProjects(context.Context, uuid.UUID, models.OrgPage) ([]*models.Project, int, error)
}

type OrgAdminPermission interface {
	AssertAccessAllProjects(context.Context, *auth.Identity) error
}

type AdminMemberships interface {
	AssertActiveOrgAccess(context.Context, *auth.Identity) error
	FindMember(context.Context, access.Scope, access.Actor) (*access.Membership, error)
	Insert(context.Context, *access.Membership) error
	ReplaceRoles(context.Context, uuid.UUID, []access.RoleInput, time.Time) error
}

type OrgAdminDeps struct {
	Projects    OrgProjectReader
	Permission  OrgAdminPermission
	Memberships pgtx.Runner[AdminMemberships]
}

type OrgProjectsPage struct {
	Search        string
	Limit, Offset float64
}

func (s *Service) ListOrgProjects(ctx context.Context, actor *auth.Identity, page OrgProjectsPage) ([]*models.Project, int, error) {
	if err := s.deps.OrgAdmin.Permission.AssertAccessAllProjects(ctx, actor); err != nil {
		return nil, 0, err
	}
	if math.IsInf(page.Limit, 0) {
		page.Limit = 0
	}
	if math.IsInf(page.Offset, 0) {
		page.Offset = 0
	}
	limit, offset := math.Trunc(page.Limit), math.Trunc(page.Offset)
	if limit < 0 || offset < 0 {
		return nil, 0, errutil.DatabaseErr("List org projects").WithName("List org projects")
	}
	if (page.Limit != 0 && limit == 0) || offset >= float64(math.MaxInt64) {
		return []*models.Project{}, 0, nil
	}
	projects, count, err := s.deps.OrgAdmin.Projects.ListOrgProjects(ctx, actor.OrgID, models.OrgPage{Search: page.Search, Limit: int(limit), Offset: int(offset)})
	if err != nil {
		return nil, 0, errutil.DatabaseErr("List org projects").WithName("List org projects").WithErr(err)
	}
	return projects, count, nil
}

type AdminAccessGrant struct {
	Project     *models.Project
	Membership  *access.Membership
	IsNewMember bool
}

func (s *Service) GrantAdminAccessAsOrgAdmin(ctx context.Context, actor *auth.Identity, projectID string) (AdminAccessGrant, error) {
	if err := s.deps.OrgAdmin.Permission.AssertAccessAllProjects(ctx, actor); err != nil {
		return AdminAccessGrant{}, err
	}
	project, err := s.deps.Projects.FindProject(ctx, projectID)
	if err != nil {
		return AdminAccessGrant{}, err
	}
	if project == nil || project.OrgID() != actor.OrgID {
		return AdminAccessGrant{}, errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	out := AdminAccessGrant{Project: project}
	user := access.Actor{ID: actor.ActorID, Kind: access.ActorUser}
	scope := access.ProjectScope(project.OrgID(), project.ID())
	roles := []access.RoleInput{{Role: "admin"}}
	err = s.deps.OrgAdmin.Memberships.Run(ctx, func(ctx context.Context, memberships AdminMemberships, _ *pgtx.Tx) error {
		if err := memberships.AssertActiveOrgAccess(ctx, actor); err != nil {
			return err
		}
		found, err := memberships.FindMember(ctx, scope, user)
		if err != nil {
			return err
		}
		now := time.Now()
		if found != nil {
			out.Membership = found
			return memberships.ReplaceRoles(ctx, found.ID(), roles, now)
		}
		member, err := access.NewMembership(access.NewMembershipInput{Scope: scope, Actor: user, Roles: roles}, now)
		if err != nil {
			return err
		}
		out.Membership, out.IsNewMember = member, true
		return memberships.Insert(ctx, member)
	})
	if err != nil {
		return AdminAccessGrant{}, err
	}
	return out, nil
}
