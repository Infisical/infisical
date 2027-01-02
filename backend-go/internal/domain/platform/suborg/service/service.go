package service

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	org "github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/suborg/models"
	"github.com/infisical/api/internal/domain/platform/suborg/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Directory interface {
	FindSubOrganization(context.Context, uuid.UUID, uuid.UUID) (*org.Organization, error)
	FindSubOrganizationBySlug(context.Context, uuid.UUID, string) (*org.Organization, error)
	CountSubOrganizations(context.Context, uuid.UUID) (int, error)
}
type Catalog interface {
	ListSubOrganizations(context.Context, org.SubOrgQuery, *accesscontrol.Actor) (org.SubOrgPage, error)
	RenameSubOrganization(context.Context, uuid.UUID, org.SubOrgRename) (*org.Organization, error)
}
type License interface {
	GetPlan(context.Context, string) *license.Plan
	GetResourceLimits(context.Context, string) license.ResourceLimits
}
type Permission interface {
	GetOrgPermission(context.Context, *auth.Identity, uuid.UUID, orgpermission.ActionScope) (*orgpermission.Permission, error)
}
type Provisioner interface {
	Bootstrap(context.Context, *pgtx.Tx, uuid.UUID, accesscontrol.Actor) error
	MeterCreated(context.Context, uuid.UUID)
}
type Deletion interface {
	Cleanup(context.Context, uuid.UUID) error
	EmitDeleted(context.Context, *pgtx.Tx, uuid.UUID, uuid.UUID) error
}

type Deps struct {
	Directory   Directory
	Catalog     Catalog
	License     License
	Permission  Permission
	Provisioner Provisioner
	Deletion    Deletion
	Tx          pgtx.Runner[store.Store]
}

type Service struct {
	deps *Deps
}

func New(_ context.Context, _ *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps}
}

func RootID(actor *auth.Identity) uuid.UUID {
	if actor.RootOrgID != uuid.Nil {
		return actor.RootOrgID
	}
	return actor.OrgID
}
func rootActor(actor *auth.Identity) *auth.Identity {
	root := *actor
	root.OrgID, root.RootOrgID, root.ParentOrgID = RootID(actor), RootID(actor), uuid.Nil
	return &root
}
func principal(actor *auth.Identity) accesscontrol.Actor {
	kind := accesscontrol.ActorUser
	if actor.Actor == auth.ActorTypeIdentity {
		kind = accesscontrol.ActorIdentity
	}
	return accesscontrol.Actor{Kind: kind, ID: actor.ActorID}
}
func (s *Service) allow(ctx context.Context, actor *auth.Identity, action string) error {
	p, err := s.deps.Permission.GetOrgPermission(ctx, actor, actor.OrgID, orgpermission.ScopeParentOrganization)
	if err != nil {
		return err
	}
	return p.Assert(action, orgpermission.SubjectSubOrganization, nil)
}
func (s *Service) find(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Record, error) {
	if id == uuid.Nil {
		return nil, models.NotFound()
	}
	row, err := s.deps.Directory.FindSubOrganization(ctx, RootID(actor), id)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, models.NotFound()
	}
	return models.FromOrganization(row), nil
}
func (s *Service) checkSlug(ctx context.Context, r *models.Record, slug string) error {
	holder, err := s.deps.Directory.FindSubOrganizationBySlug(ctx, r.ParentID, slug)
	if err != nil {
		return err
	}
	return r.CheckSlug(slug, holder)
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, change models.Change) (*models.Record, error) {
	change, err := change.Validate()
	if err != nil {
		return nil, err
	}
	if change.Name == nil {
		return nil, errutil.Invalid("Required", "name")
	}
	if err := s.allow(ctx, actor, orgpermission.SubOrgActionCreate); err != nil {
		return nil, err
	}
	root := RootID(actor)
	if err := s.deps.License.GetPlan(ctx, root.String()).AssertWithMessage(license.FeatureSubOrganization,
		"Sub-organization creation failed. Please upgrade your instance to Infisical's Enterprise plan."); err != nil {
		return nil, err
	}
	limits := s.deps.License.GetResourceLimits(ctx, root.String())
	if limits.Max(license.ResourceSubOrgsPerOrg) != nil {
		used, err := s.deps.Directory.CountSubOrganizations(ctx, root)
		if err != nil {
			return nil, err
		}
		if err := limits.AssertWithin(license.ResourceSubOrgsPerOrg, used, 1, func(max int) string {
			return fmt.Sprintf("Your organization already has the maximum of %d sub-organizations. Delete sub-organizations you no longer use before creating another.", max)
		}); err != nil {
			return nil, err
		}
	}
	row := models.New(*change.Name, *change.WithDerivedSlug().Slug, root, actor.OrgID, time.Now().UTC())
	if err := s.checkSlug(ctx, row, row.Slug); err != nil {
		return nil, err
	}
	creator := principal(actor)
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, tx *pgtx.Tx) error {
		if err := st.Create(ctx, row); err != nil {
			return err
		}
		if err := st.AddMember(ctx, row.ID, creator, orgpermission.RoleAdmin); err != nil {
			return err
		}
		if err := s.deps.Provisioner.Bootstrap(ctx, tx, row.ID, creator); err != nil {
			return err
		}
		tx.AfterCommit(func(ctx context.Context) { s.deps.Provisioner.MeterCreated(ctx, row.ID) })
		return nil
	})
	if err != nil {
		return nil, err
	}
	return row, nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Record, error) {
	row, err := s.find(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	if err := s.allow(ctx, rootActor(actor), orgpermission.SubOrgActionDelete); err != nil {
		return nil, err
	}
	if err := s.deps.Deletion.Cleanup(ctx, id); err != nil {
		return nil, err
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, tx *pgtx.Tx) error {
		deleted, err := st.Delete(ctx, row.RootID, id)
		if err != nil {
			return err
		}
		if !deleted {
			return errutil.NotFound("Organization with ID '%s' not found", id)
		}
		return s.deps.Deletion.EmitDeleted(ctx, tx, id, row.RootID)
	})
	if err != nil {
		return nil, err
	}
	return row, nil
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, query org.SubOrgQuery, accessible bool) (org.SubOrgPage, error) {
	root := rootActor(actor)
	if _, err := s.deps.Permission.GetOrgPermission(ctx, root, root.OrgID, orgpermission.ScopeAny); err != nil {
		return org.SubOrgPage{}, err
	}
	query.RootOrgID = root.OrgID
	var owner *accesscontrol.Actor
	if accessible {
		p := principal(actor)
		owner = &p
	}
	return s.deps.Catalog.ListSubOrganizations(ctx, query, owner)
}

func (s *Service) Rename(ctx context.Context, actor *auth.Identity, id uuid.UUID, change models.Change) (*models.Record, error) {
	change, err := change.Validate()
	if err != nil {
		return nil, err
	}
	if change.Name == nil && change.Slug == nil {
		return nil, errutil.Invalid("At least one field (name or slug) must be provided")
	}
	row, err := s.find(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	if err := s.allow(ctx, rootActor(actor), orgpermission.SubOrgActionEdit); err != nil {
		return nil, err
	}
	change = change.WithDerivedSlug()
	if change.Slug != nil {
		if err := s.checkSlug(ctx, row, *change.Slug); err != nil {
			return nil, err
		}
	}
	result, err := s.deps.Catalog.RenameSubOrganization(ctx, id, org.SubOrgRename{Name: change.Name, Slug: change.Slug})
	if err != nil {
		return nil, err
	}
	if result == nil {
		return nil, models.NotFound()
	}
	return models.FromOrganization(result), nil
}

func (s *Service) Join(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Record, error) {
	if err := s.deps.License.GetPlan(ctx, RootID(actor).String()).AssertWithMessage(license.FeatureSubOrganization,
		"Sub-organization feature is not available. Please upgrade your instance to Infisical's Enterprise plan."); err != nil {
		return nil, err
	}
	row, err := s.find(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	if err := s.allow(ctx, rootActor(actor), orgpermission.SubOrgActionDirectAccess); err != nil {
		return nil, err
	}
	holder := principal(actor)
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		existing, err := st.HasMember(ctx, id, holder)
		if err != nil {
			return err
		}
		if existing {
			return errutil.BadRequest("You are already a member of this sub-organization")
		}
		return st.AddMember(ctx, id, holder, orgpermission.RoleMember)
	})
	if err != nil {
		return nil, err
	}
	return row, nil
}
