package service

import (
	"context"
	"fmt"
	"log/slog"
	"strings"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	"github.com/infisical/api/internal/domain/platform/additionalprivilege/models"
	"github.com/infisical/api/internal/domain/platform/additionalprivilege/store"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/nanoid"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
)

type PrivilegeReader interface {
	FindByNameInProject(context.Context, string, string) (*access.Privilege, error)
	Get(context.Context, string, access.Actor, uuid.UUID) (*access.Privilege, error)
	List(context.Context, string, access.Actor) ([]*access.Privilege, error)
}

type PrivilegeWriter interface {
	Create(context.Context, accessservice.CreatePrivilegeInput) (*access.Privilege, error)
	Change(context.Context, string, access.Actor, uuid.UUID, access.PrivilegeChanges, accessservice.PrivilegeCountCap) (*access.Privilege, error)
	Delete(context.Context, string, access.Actor, uuid.UUID) (*access.Privilege, error)
}

type ProjectPermission interface {
	Rules(context.Context, *auth.Identity, string) (*casl.Ability, error)
	AssertFolderGrantBoundaryAvailable(context.Context, *auth.Identity, string) error
}

type Memberships interface {
	HasDirectMembership(context.Context, uuid.UUID, string, access.Actor, bool) (bool, error)
}

type Plan interface {
	ProjectResourceLimits(context.Context, uuid.UUID) license.ResourceLimits
}

type Deps struct {
	Store       store.Store
	Reader      PrivilegeReader
	Writer      PrivilegeWriter
	Permission  ProjectPermission
	Memberships Memberships
	Plan        Plan
}

type Service struct{ deps Deps }

func New(_ context.Context, _ *slog.Logger, deps *Deps) *Service { return &Service{deps: *deps} }

type Target struct{ ProjectSlug, IdentityID string }

func (t Target) identity() (access.Actor, error) {
	id, err := uuid.Parse(t.IdentityID)
	if err != nil {
		return access.Actor{}, errutil.BadRequest("Actor doesn't have membership")
	}
	return access.Actor{Kind: access.ActorIdentity, ID: id}, nil
}

func missingPermissions() error {
	return errutil.Unauthorized("Permission or privilegePermission must be provided")
}

func (s *Service) project(ctx context.Context, actor *auth.Identity, slug string) (*models.Project, error) {
	p, err := s.deps.Store.FindProjectBySlug(ctx, actor.OrgID, slug)
	if err != nil {
		return nil, err
	}
	if p == nil {
		return nil, errutil.NotFound("Project with slug %s not found", slug)
	}
	return p, nil
}

func (s *Service) namedPrivilege(ctx context.Context, projectID, name string) (*access.Privilege, error) {
	found, err := s.deps.Reader.FindByNameInProject(ctx, projectID, name)
	if err != nil {
		return nil, err
	}
	if found == nil {
		return nil, errutil.NotFound("Privilege with name %s not found", name)
	}
	return found, nil
}

func (s *Service) membership(ctx context.Context, actor *auth.Identity, p *models.Project, target Target, projectOnly bool) (access.Actor, error) {
	holder, err := target.identity()
	if err != nil {
		return access.Actor{}, err
	}
	direct, err := s.deps.Memberships.HasDirectMembership(ctx, actor.OrgID, p.ID, holder, projectOnly)
	if err != nil {
		return access.Actor{}, err
	}
	if !direct {
		return access.Actor{}, errutil.BadRequest("Actor doesn't have membership")
	}
	return holder, nil
}

func (s *Service) countCap(ctx context.Context, actor *auth.Identity, action string) accessservice.PrivilegeCountCap {
	limits := s.deps.Plan.ProjectResourceLimits(ctx, actor.OrgID)
	if limits.Max(license.ResourcePrivilegesPerMembership) == nil {
		return nil
	}
	return func(used int) error {
		return limits.AssertWithin(license.ResourcePrivilegesPerMembership, used, 1, func(maximum int) string {
			return fmt.Sprintf("This identity already has the maximum of %d additional privileges in this project. Delete privileges they no longer need before %s.", maximum, action)
		})
	}
}

func (s *Service) assertCanGrant(ctx context.Context, actor *auth.Identity, p *models.Project, target Target, actorRules *casl.Ability, rules []casl.Rule, message string) (access.Actor, error) {
	holder, err := target.identity()
	if err != nil {
		return access.Actor{}, err
	}
	targetActor := actor
	if actor.Actor != auth.ActorTypeIdentity || actor.ActorID != holder.ID {
		targetActor = &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: holder.ID, OrgID: actor.OrgID, RootOrgID: actor.RootOrgID}
	}
	targetRules, err := s.deps.Permission.Rules(ctx, targetActor, p.ID)
	if err != nil {
		return access.Actor{}, err
	}
	if p.NeedsFolderGrantBoundary() {
		if err := s.deps.Permission.AssertFolderGrantBoundaryAvailable(ctx, actor, p.ID); err != nil {
			return access.Actor{}, err
		}
		if targetActor != actor {
			if err := s.deps.Permission.AssertFolderGrantBoundaryAvailable(ctx, targetActor, p.ID); err != nil {
				return access.Actor{}, err
			}
		}
	}
	if err := assertGrant(actorRules, targetRules, p.UsesNewPrivilegeSystem(), target.IdentityID, rules, message); err != nil {
		return access.Actor{}, err
	}
	return s.membership(ctx, actor, p, target, true)
}

func (s *Service) checkedRules(ctx context.Context, actor *auth.Identity, p *models.Project, action string) (*casl.Ability, error) {
	rules, err := s.deps.Permission.Rules(ctx, actor, p.ID)
	if err != nil {
		return nil, err
	}
	if err := rules.Assert(action, project.SubIdentity, nil); err != nil {
		return nil, err
	}
	return rules, nil
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, target Target, name string, permissions []models.Permission, temporary access.TemporaryInput) (*access.Privilege, error) {
	if permissions == nil {
		return nil, missingPermissions()
	}
	p, err := s.project(ctx, actor, target.ProjectSlug)
	if err != nil {
		return nil, err
	}
	actorRules, err := s.checkedRules(ctx, actor, p, project.IdentityActionEdit.Name())
	if err != nil {
		return nil, err
	}
	if err := p.AssertAllowsAdditionalPrivileges(); err != nil {
		return nil, err
	}
	rules := models.LegacyRules(permissions)
	holder, err := s.assertCanGrant(ctx, actor, p, target, actorRules, rules, "Failed to create additional privileges")
	if err != nil {
		return nil, err
	}
	if name == "" {
		name = strings.ToLower(nanoid.AlphaNumeric(8))
	}
	return s.deps.Writer.Create(ctx, accessservice.CreatePrivilegeInput{ProjectID: p.ID, Holder: holder, Name: name, Rules: rules, Temporary: temporary, CountCap: s.countCap(ctx, actor, "creating another")})
}

func (s *Service) Change(ctx context.Context, actor *auth.Identity, target Target, name string, permissions []models.Permission, changes access.PrivilegeChanges) (*access.Privilege, error) {
	if permissions == nil {
		return nil, missingPermissions()
	}
	p, err := s.project(ctx, actor, target.ProjectSlug)
	if err != nil {
		return nil, err
	}
	current, err := s.namedPrivilege(ctx, p.ID, name)
	if err != nil {
		return nil, err
	}
	actorRules, err := s.checkedRules(ctx, actor, p, project.IdentityActionEdit.Name())
	if err != nil {
		return nil, err
	}
	rules := models.LegacyRules(permissions)
	holder, err := s.assertCanGrant(ctx, actor, p, target, actorRules, rules, "Failed to update additional privileges")
	if err != nil {
		return nil, err
	}
	changes.Rules = rules
	return s.deps.Writer.Change(ctx, p.ID, holder, current.ID(), changes, s.countCap(ctx, actor, "extending this expired one"))
}

func (s *Service) resolveMember(ctx context.Context, actor *auth.Identity, target Target, name *string, action string) (*models.Project, access.Actor, uuid.UUID, error) {
	p, err := s.project(ctx, actor, target.ProjectSlug)
	if err != nil {
		return nil, access.Actor{}, uuid.Nil, err
	}
	var id uuid.UUID
	if name != nil {
		current, err := s.namedPrivilege(ctx, p.ID, *name)
		if err != nil {
			return nil, access.Actor{}, uuid.Nil, err
		}
		id = current.ID()
	}
	if _, err := s.checkedRules(ctx, actor, p, action); err != nil {
		return nil, access.Actor{}, uuid.Nil, err
	}
	holder, err := s.membership(ctx, actor, p, target, false)
	return p, holder, id, err
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, target Target, name string) (*access.Privilege, error) {
	p, holder, id, err := s.resolveMember(ctx, actor, target, &name, project.IdentityActionRead.Name())
	if err != nil {
		return nil, err
	}
	return s.deps.Reader.Get(ctx, p.ID, holder, id)
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, target Target) ([]*access.Privilege, error) {
	p, holder, _, err := s.resolveMember(ctx, actor, target, nil, project.IdentityActionRead.Name())
	if err != nil {
		return nil, err
	}
	return s.deps.Reader.List(ctx, p.ID, holder)
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, target Target, name string) (*access.Privilege, error) {
	p, holder, id, err := s.resolveMember(ctx, actor, target, &name, project.IdentityActionEdit.Name())
	if err != nil {
		return nil, err
	}
	return s.deps.Writer.Delete(ctx, p.ID, holder, id)
}
