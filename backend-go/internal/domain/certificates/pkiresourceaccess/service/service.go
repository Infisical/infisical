// Package service grants Admin and Operator access on PKI resources (certificate authorities, certificate
// policies and certificate profiles) and builds the resource permission every Certificate Manager route
// on those resources checks.
// Spec: backend/src/services/pki-resource-access and
// backend/src/domains/certificates/cert-manager/ce/services/pki-resource-permission.
package service

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/models"
	"github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Directory reads who grantees are, for the Manage Access roster.
type Directory interface {
	Details(ctx context.Context, kind models.MemberKind, ids []uuid.UUID) (map[uuid.UUID]models.Details, error)
}

// Events records a grant removal in the access-control event outbox, in the removing transaction.
type Events interface {
	MembershipRemoved(ctx context.Context, tx *pgtx.Tx, scope models.Scope, removed models.Membership) error
}

type Deps struct {
	Store     store.Store
	Tx        pgtx.Runner[store.Store]
	Directory Directory
	Events    Events
	Now       func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger, deps: deps}
}

func memberKindOf(actor *auth.Identity) (models.MemberKind, bool) {
	switch actor.Actor {
	case auth.ActorTypeUser:
		return models.MemberUser, true
	case auth.ActorTypeIdentity:
		return models.MemberIdentity, true
	}
	return "", false
}

// ResourceScope names one resource's grants; resource ids are stored lowercased.
func ResourceScope(actor *auth.Identity, projectID string, t models.ResourceType, resourceID string) models.Scope {
	return models.Scope{OrgID: actor.OrgID, ProjectID: projectID, ResourceType: t, ResourceID: strings.ToLower(resourceID)}
}

func (s *Service) standing(ctx context.Context, actor *auth.Identity, projectID string, resource *models.Scope) (models.Standing, error) {
	kind, ok := memberKindOf(actor)
	if !ok {
		return models.Standing{}, nil
	}
	return s.deps.Store.Standing(ctx, actor.OrgID, projectID, kind, actor.ActorID, resource)
}

// Permission builds what the actor may do on one resource. It does not check the resource exists.
func (s *Service) Permission(ctx context.Context, actor *auth.Identity, scope models.Scope) (*models.Permission, error) {
	st, err := s.standing(ctx, actor, scope.ProjectID, &scope)
	if err != nil {
		return nil, err
	}
	in := st.PermissionInput(scope.ResourceType, s.deps.Now())
	if actor.AuthMode == auth.AuthModeOAuth && actor.OAuthScopes != nil {
		in.Delegated, in.OAuthScopes = true, actor.OAuthScopes
	}
	return models.NewPermission(in)
}

func denied(refusal *errutil.Error, t models.ResourceType, action models.Action) error {
	return auditlog.Denied(refusal, auditlog.Denial{Action: string(action), Subject: string(t)})
}

func (s *Service) resource(ctx context.Context, scope models.Scope) (*models.Resource, error) {
	resource, err := s.deps.Store.FindResource(ctx, scope.ProjectID, scope.ResourceType, scope.ResourceID)
	if err != nil {
		return nil, err
	}
	if resource == nil {
		return nil, scope.ResourceType.NotFound(scope.ResourceID)
	}
	return resource, nil
}

// assert loads the resource, then checks the actor may take action on it.
func (s *Service) assert(ctx context.Context, actor *auth.Identity, scope models.Scope, action models.Action) (*models.Resource, *models.Permission, error) {
	resource, err := s.resource(ctx, scope)
	if err != nil {
		return nil, nil, err
	}
	permission, err := s.Permission(ctx, actor, scope)
	if err != nil {
		return nil, nil, err
	}
	if refusal := permission.Refusal(action, resource.Name); refusal != nil {
		return nil, nil, denied(refusal, scope.ResourceType, action)
	}
	return resource, permission, nil
}

// MyRoles is the caller's strongest role per resource of one type.
type MyRoles struct {
	IsProjectAdmin    bool
	RolesByResourceID map[string]models.Role
}

func (s *Service) ListMyRoles(ctx context.Context, actor *auth.Identity, projectID string, t models.ResourceType) (*MyRoles, error) {
	st, err := s.standing(ctx, actor, projectID, nil)
	if err != nil {
		return nil, err
	}
	now := s.deps.Now()
	if !st.IsProductMember(now) {
		return nil, errutil.Forbidden(models.NotProductMember).WithName("PermissionDenied")
	}
	kind, _ := memberKindOf(actor)
	held, err := s.deps.Store.MyResourceRoles(ctx, projectID, t, kind, actor.ActorID)
	if err != nil {
		return nil, err
	}
	return &MyRoles{IsProjectAdmin: st.IsProjectAdmin(now), RolesByResourceID: models.MyRoles(held, now)}, nil
}

// Grant is a direct Admin or Operator grant as the roster shows it.
type Grant struct {
	Membership    models.Membership
	Role          models.Role
	Details       *models.Details
	CountsAsAdmin bool
}

func (g Grant) TargetLabel() string { return models.TargetLabel(g.Membership.ActorID, g.Details) }

// Roster is everyone with direct access to a resource and what the caller may do there.
type Roster struct {
	ResourceName string
	AdminCount   int
	Capabilities models.Capabilities
	Grants       []Grant
}

func (s *Service) details(ctx context.Context, memberships []models.Membership) (map[models.MemberKind]map[uuid.UUID]models.Details, error) {
	ids := map[models.MemberKind][]uuid.UUID{}
	for _, m := range memberships {
		ids[m.Kind] = append(ids[m.Kind], m.ActorID)
	}
	found := map[models.MemberKind]map[uuid.UUID]models.Details{}
	for kind, kindIDs := range ids {
		d, err := s.deps.Directory.Details(ctx, kind, kindIDs)
		if err != nil {
			return nil, err
		}
		found[kind] = d
	}
	return found, nil
}

func toGrant(m models.Membership, details map[models.MemberKind]map[uuid.UUID]models.Details, now time.Time) (Grant, bool) {
	role := m.ActiveRole(now)
	if role == "" {
		return Grant{}, false
	}
	g := Grant{Membership: m, Role: role}
	if d, ok := details[m.Kind][m.ActorID]; ok {
		g.Details = &d
	}
	return g, true
}

// judgeAdmins splits the resource's permanent Admins into those live in Certificate Manager and the rest.
func (s *Service) judgeAdmins(ctx context.Context, scope models.Scope, memberships []models.Membership) (models.AdminJudgement, error) {
	var judged models.AdminJudgement
	now := s.deps.Now()
	for _, m := range memberships {
		if !m.HoldsPermanently(models.RoleAdmin) {
			continue
		}
		st, err := s.deps.Store.Standing(ctx, scope.OrgID, scope.ProjectID, m.Kind, m.ActorID, nil)
		if err != nil {
			return judged, err
		}
		if st.ProductAccess(now) == models.LiveInProduct {
			judged.CanAct = append(judged.CanAct, m.ID)
		} else {
			judged.CannotAct = append(judged.CannotAct, m.ID)
		}
	}
	return judged, nil
}

func (s *Service) ListAccess(ctx context.Context, actor *auth.Identity, scope models.Scope) (*Roster, error) {
	resource, permission, err := s.assert(ctx, actor, scope, models.ActionRead)
	if err != nil {
		return nil, err
	}
	memberships, err := s.deps.Store.ListMemberships(ctx, scope)
	if err != nil {
		return nil, err
	}
	details, err := s.details(ctx, memberships)
	if err != nil {
		return nil, err
	}
	judged, err := s.judgeAdmins(ctx, scope, memberships)
	if err != nil {
		return nil, err
	}
	now := s.deps.Now()
	roster := &Roster{ResourceName: resource.Name, AdminCount: len(judged.CanAct), Capabilities: permission.Capabilities(), Grants: []Grant{}}
	for _, m := range memberships {
		if g, ok := toGrant(m, details, now); ok {
			g.CountsAsAdmin = judged.Counts(m.ID)
			roster.Grants = append(roster.Grants, g)
		}
	}
	return roster, nil
}

// Change is the outcome of a grant, role change or revocation, for the audit log.
type Change struct {
	ResourceName string
	Grant        Grant
}

func (s *Service) savedGrant(ctx context.Context, m *models.Membership, failure string) (Grant, error) {
	details, err := s.details(ctx, []models.Membership{*m})
	if err != nil {
		return Grant{}, err
	}
	g, ok := toGrant(*m, details, s.deps.Now())
	if !ok {
		return Grant{}, errutil.BadRequest("%s", failure)
	}
	return g, nil
}

type GrantInput struct {
	Kind    models.MemberKind
	ActorID uuid.UUID
	Role    models.Role
}

func (s *Service) GrantAccess(ctx context.Context, actor *auth.Identity, scope models.Scope, in GrantInput) (*Change, error) {
	resource, _, err := s.assert(ctx, actor, scope, models.ActionManageAccess)
	if err != nil {
		return nil, err
	}
	target, err := s.deps.Store.Standing(ctx, scope.OrgID, scope.ProjectID, in.Kind, in.ActorID, nil)
	if err != nil {
		return nil, err
	}
	if err := target.ProductAccess(s.deps.Now()).AssertCanReceive(in.Kind, scope.ResourceType); err != nil {
		return nil, err
	}
	existing, err := s.deps.Store.FindMembershipOf(ctx, scope, in.Kind, in.ActorID)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return nil, models.AlreadyGranted(scope.ResourceType)
	}
	var saved *models.Membership
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		if in.Kind != models.MemberGroup {
			if err := st.LockOrgAccess(ctx, scope.OrgID, in.ActorID); err != nil {
				return err
			}
			standing, err := st.Standing(ctx, scope.OrgID, scope.ProjectID, in.Kind, in.ActorID, nil)
			if err != nil {
				return err
			}
			if !standing.InOrg {
				return models.LostOrgAccess(in.ActorID)
			}
		}
		saved, err = st.InsertMembership(ctx, scope, in.Kind, in.ActorID, in.Role)
		return err
	})
	if errors.Is(err, store.ErrAlreadyGranted) {
		return nil, models.AlreadyGranted(scope.ResourceType)
	}
	if err != nil {
		return nil, err
	}
	grant, err := s.savedGrant(ctx, saved, "Could not save access grant.")
	if err != nil {
		return nil, err
	}
	return &Change{ResourceName: resource.Name, Grant: grant}, nil
}

func (s *Service) findGrant(ctx context.Context, scope models.Scope, membershipID uuid.UUID) (*models.Membership, error) {
	m, err := s.deps.Store.FindMembership(ctx, scope, membershipID)
	if err != nil {
		return nil, err
	}
	if m == nil {
		return nil, models.GrantNotFound(membershipID)
	}
	return m, nil
}

// retainAdmin refuses a change to the given memberships that would leave the resource with no Admin who can
// act. It runs under the last-Admin lock, counting only Admins still there and judged able to act before the
// change; an Admin not judged unable (one promoted after the judgement) counts as one the change would lose.
func retainAdmin(ctx context.Context, st store.Store, scope models.Scope, judged models.AdminJudgement, changing uuid.UUID) error {
	if err := st.LockLastAdmin(ctx, scope); err != nil {
		return err
	}
	memberships, err := st.ListMemberships(ctx, scope)
	if err != nil {
		return err
	}
	cannotAct := map[uuid.UUID]bool{}
	for _, id := range judged.CannotAct {
		cannotAct[id] = true
	}
	losesAdmin := false
	for _, m := range memberships {
		if !m.IsActive || !m.HoldsPermanently(models.RoleAdmin) {
			continue
		}
		if m.ID == changing {
			losesAdmin = !cannotAct[m.ID]
			continue
		}
		if judged.Counts(m.ID) {
			return nil
		}
	}
	if losesAdmin {
		return errutil.BadRequest("%s", scope.ResourceType.LastAdminRefusal())
	}
	return nil
}

func (s *Service) UpdateAccess(ctx context.Context, actor *auth.Identity, scope models.Scope, membershipID uuid.UUID, role models.Role) (*Change, error) {
	resource, _, err := s.assert(ctx, actor, scope, models.ActionManageAccess)
	if err != nil {
		return nil, err
	}
	if _, err := s.findGrant(ctx, scope, membershipID); err != nil {
		return nil, err
	}
	memberships, err := s.deps.Store.ListMemberships(ctx, scope)
	if err != nil {
		return nil, err
	}
	judged, err := s.judgeAdmins(ctx, scope, memberships)
	if err != nil {
		return nil, err
	}
	var saved *models.Membership
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		current, err := st.FindMembership(ctx, scope, membershipID)
		if err != nil {
			return err
		}
		if current == nil {
			return models.GrantNotFound(membershipID)
		}
		if role != models.RoleAdmin {
			if err := retainAdmin(ctx, st, scope, judged, membershipID); err != nil {
				return err
			}
		}
		if err := st.ReplaceRole(ctx, membershipID, role); err != nil {
			return err
		}
		saved, err = st.FindMembership(ctx, scope, membershipID)
		return err
	})
	if err != nil {
		return nil, err
	}
	grant, err := s.savedGrant(ctx, saved, "Could not update access grant.")
	if err != nil {
		return nil, err
	}
	return &Change{ResourceName: resource.Name, Grant: grant}, nil
}

// Revocation is the removed grant, for the audit log.
type Revocation struct {
	ResourceName string
	Membership   models.Membership
	TargetLabel  string
}

func (s *Service) RevokeAccess(ctx context.Context, actor *auth.Identity, scope models.Scope, membershipID uuid.UUID) (*Revocation, error) {
	resource, _, err := s.assert(ctx, actor, scope, models.ActionManageAccess)
	if err != nil {
		return nil, err
	}
	existing, err := s.findGrant(ctx, scope, membershipID)
	if err != nil {
		return nil, err
	}
	details, err := s.details(ctx, []models.Membership{*existing})
	if err != nil {
		return nil, err
	}
	targetLabel := existing.ActorID.String()
	if g, ok := toGrant(*existing, details, s.deps.Now()); ok {
		targetLabel = g.TargetLabel()
	}
	memberships, err := s.deps.Store.ListMemberships(ctx, scope)
	if err != nil {
		return nil, err
	}
	judged, err := s.judgeAdmins(ctx, scope, memberships)
	if err != nil {
		return nil, err
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, tx *pgtx.Tx) error {
		if err := retainAdmin(ctx, st, scope, judged, membershipID); err != nil {
			return err
		}
		current, err := st.FindMembership(ctx, scope, membershipID)
		if err != nil {
			return err
		}
		if current == nil {
			return models.GrantNotFound(membershipID)
		}
		if err := st.DeleteMembership(ctx, membershipID); err != nil {
			return err
		}
		return s.deps.Events.MembershipRemoved(ctx, tx, scope, *current)
	})
	if err != nil {
		return nil, err
	}
	return &Revocation{ResourceName: resource.Name, Membership: *existing, TargetLabel: targetLabel}, nil
}
