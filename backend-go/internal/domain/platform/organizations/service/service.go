// Package service holds the organization's own reads and settings: the request's organization, a
// user's organization lists and the privilege system upgrade. Each write is one statement, so there
// is no transaction.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/organizations/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const membershipStatusInvited = "invited"

// Membership is one organization membership row that reaches a user: their own, or one of a group
// they are in.
type Membership struct {
	OrgID      uuid.UUID
	ViaGroupID *uuid.UUID
	Status     *string
	IsActive   bool
	CreatedAt  time.Time
	Roles      []string
}

func (m Membership) isPendingInvitation() bool {
	return m.Status != nil && *m.Status == membershipStatusInvited
}

// Memberships lists every organization membership a principal holds, directly or through a group
// (Access Control).
type Memberships interface {
	ListOrgMembershipsReaching(ctx context.Context, actor accesscontrol.Actor) ([]Membership, error)
}

// Permission builds the actor's organization permission, refusing another organization, a
// non-member and the wrong organization level.
type Permission interface {
	GetOrgPermission(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, scope orgpermission.ActionScope) (*orgpermission.Permission, error)
}

type Deps struct {
	Store            store.Store
	Permission       Permission
	Memberships      Memberships
	Tx               pgtx.Runner[store.Store]
	Provisioner      OrganizationProvisioner
	Plans            SettingsPlans
	Federation       SettingsFederation
	SettingsRoles    SettingsRoles
	SettingsCache    SettingsCache
	DeletionSessions DeletionSessions
	DeletionEffects  DeletionEffects
	AdminAccess      InstanceAdminAccess
	IsCloud          bool
	SMTPConfigured   bool
	// DefaultUserTokenExpiration is JWT_REFRESH_LIFETIME, used when the organization sets no session lifetime.
	DefaultUserTokenExpiration string
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "organizations")), deps: deps}
}

// UserOrganization is a root organization with one role of the user's own membership in it.
type UserOrganization struct {
	models.View
	UserRole     string
	UserJoinedAt time.Time
}

// SubOrganization is a sub-organization the user reaches, under one of their root organizations.
type SubOrganization struct {
	ID           uuid.UUID
	Name         string
	Slug         string
	UserJoinedAt time.Time
}

type OrganizationWithSubOrgs struct {
	models.View
	UserJoinedAt     time.Time
	SubOrganizations []SubOrganization
}

// FindRootOrgID is nil when the organization does not exist.
func (s *Service) FindRootOrgID(ctx context.Context, orgID uuid.UUID) (*uuid.UUID, error) {
	return s.deps.Store.FindRootOrgID(ctx, orgID)
}

// FindAnyOrganization reads a root organization or a sub-organization. Nil when it does not exist.
func (s *Service) FindAnyOrganization(ctx context.Context, orgID uuid.UUID) (*models.Organization, error) {
	return s.deps.Store.Find(ctx, orgID, pgtx.Replica)
}

// GetOrganization returns the actor's organization (root or sub-organization). orgID only picks the
// permission.
func (s *Service) GetOrganization(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) (*models.View, error) {
	if _, err := s.deps.Permission.GetOrgPermission(ctx, actor, orgID, orgpermission.ScopeAny); err != nil {
		return nil, err
	}
	isSubOrg := orgpermission.Level{OrgID: actor.OrgID, RootOrgID: actor.RootOrgID}.IsSubOrg()
	view, err := s.deps.Store.FindView(ctx, actor.OrgID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	// A root organization must still be a root, and a sub-organization must still sit under the actor's root.
	isInPlace := view != nil && view.RootOrgID == nil
	if isSubOrg {
		isInPlace = view != nil && view.RootOrgID != nil && *view.RootOrgID == actor.RootOrgID
	}
	if !isInPlace {
		if isSubOrg {
			return nil, errutil.NotFound("Sub-organization with ID '%s' not found", actor.OrgID)
		}
		return nil, errutil.NotFound("Organization with ID '%s' not found", rootOrgIDOf(actor))
	}
	if view.UserTokenExpiration == nil || *view.UserTokenExpiration == "" {
		view.UserTokenExpiration = &s.deps.DefaultUserTokenExpiration
	}
	return view, nil
}

func rootOrgIDOf(actor *auth.Identity) uuid.UUID {
	if actor.RootOrgID != uuid.Nil {
		return actor.RootOrgID
	}
	return actor.OrgID
}

// ListUserOrganizations lists the root organizations the user joined, one entry per role of their
// own membership. Invitations and memberships through a group are left out.
func (s *Service) ListUserOrganizations(ctx context.Context, userID uuid.UUID) ([]UserOrganization, error) {
	memberships, err := s.deps.Memberships.ListOrgMembershipsReaching(ctx, accesscontrol.Actor{Kind: accesscontrol.ActorUser, ID: userID})
	if err != nil {
		return nil, err
	}
	direct := []Membership{}
	for _, membership := range memberships {
		if membership.ViaGroupID == nil && !membership.isPendingInvitation() {
			direct = append(direct, membership)
		}
	}
	orgs, err := s.viewsByID(ctx, direct)
	if err != nil {
		return nil, err
	}
	organizations := []UserOrganization{}
	for _, membership := range direct {
		org, found := orgs[membership.OrgID]
		if !found || org.RootOrgID != nil {
			continue
		}
		for _, role := range membership.Roles {
			organizations = append(organizations, UserOrganization{View: org, UserRole: role, UserJoinedAt: membership.CreatedAt})
		}
	}
	return organizations, nil
}

// IsAdminOfAnyOrg reports whether the user is an admin of a root organization they joined.
func (s *Service) IsAdminOfAnyOrg(ctx context.Context, userID uuid.UUID) (bool, error) {
	organizations, err := s.ListUserOrganizations(ctx, userID)
	if err != nil {
		return false, err
	}
	for _, organization := range organizations {
		if organization.UserRole == orgpermission.RoleAdmin {
			return true, nil
		}
	}
	return false, nil
}

// ListUserOrganizationsWithSubOrgs lists the root organizations the user holds a membership of
// their own in, each with the sub-organizations the user reaches, directly or through a group.
func (s *Service) ListUserOrganizationsWithSubOrgs(ctx context.Context, userID uuid.UUID) ([]OrganizationWithSubOrgs, error) {
	memberships, err := s.deps.Memberships.ListOrgMembershipsReaching(ctx, accesscontrol.Actor{Kind: accesscontrol.ActorUser, ID: userID})
	if err != nil {
		return nil, err
	}
	orgs, err := s.viewsByID(ctx, memberships)
	if err != nil {
		return nil, err
	}
	roots := []OrganizationWithSubOrgs{}
	rootIndex := map[uuid.UUID][]int{}
	for _, membership := range memberships {
		org, found := orgs[membership.OrgID]
		if !found || org.RootOrgID != nil || membership.ViaGroupID != nil {
			continue
		}
		rootIndex[org.ID] = append(rootIndex[org.ID], len(roots))
		roots = append(roots, OrganizationWithSubOrgs{View: org, UserJoinedAt: membership.CreatedAt, SubOrganizations: []SubOrganization{}})
	}
	seenSubOrgs := map[uuid.UUID]bool{}
	for _, membership := range memberships {
		org, found := orgs[membership.OrgID]
		if !found || org.RootOrgID == nil || seenSubOrgs[org.ID] {
			continue
		}
		indexes, underJoinedRoot := rootIndex[*org.RootOrgID]
		if !underJoinedRoot {
			continue
		}
		seenSubOrgs[org.ID] = true
		for _, i := range indexes {
			roots[i].SubOrganizations = append(roots[i].SubOrganizations,
				SubOrganization{ID: org.ID, Name: org.Name, Slug: org.Slug, UserJoinedAt: membership.CreatedAt})
		}
	}
	return roots, nil
}

func (s *Service) viewsByID(ctx context.Context, memberships []Membership) (map[uuid.UUID]models.View, error) {
	seen := map[uuid.UUID]bool{}
	ids := []uuid.UUID{}
	for _, membership := range memberships {
		if !seen[membership.OrgID] {
			seen[membership.OrgID] = true
			ids = append(ids, membership.OrgID)
		}
	}
	views, err := s.deps.Store.ListViewsByIDs(ctx, ids)
	if err != nil {
		return nil, err
	}
	byID := make(map[uuid.UUID]models.View, len(views))
	for _, view := range views {
		byID[view.ID] = view
	}
	return byID, nil
}

// UpgradePrivilegeSystem moves the actor's root organization to the new privilege system. One-way:
// denials are only recorded on the new privilege system.
func (s *Service) UpgradePrivilegeSystem(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) (*models.View, error) {
	permission, err := s.deps.Permission.GetOrgPermission(ctx, actor, orgID, orgpermission.ScopeParentOrganization)
	if err != nil {
		return nil, err
	}
	if !permission.HasRole(orgpermission.RoleAdmin) {
		return nil, errutil.Forbidden("Insufficient privileges - only the organization admin can upgrade the privilege system.")
	}
	if actor.Actor != auth.ActorTypeUser {
		return nil, errutil.NotFound("User with ID '%s' not found", actor.ActorID)
	}
	notFound := errutil.NotFound("Organization with ID '%s' not found", actor.OrgID)
	// Read on the primary: the upgrade is decided on this row.
	organization, err := s.deps.Store.Find(ctx, actor.OrgID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if organization == nil {
		return nil, notFound
	}
	if err := organization.UpgradePrivilegeSystem(actor.Username, time.Now()); err != nil {
		return nil, err
	}
	saved, err := s.deps.Store.SavePrivilegeSystemUpgrade(ctx, organization)
	if err != nil {
		return nil, err
	}
	if !saved {
		return nil, errutil.BadRequest("Privilege system already upgraded")
	}
	// Read on the primary: it must show the write just made.
	upgraded, err := s.deps.Store.FindView(ctx, organization.ID(), pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if upgraded == nil {
		return nil, notFound
	}
	return upgraded, nil
}
