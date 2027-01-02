// Package service decides what an actor may do and reach in an Agent Vault project, and which project a request
// is about.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	"github.com/infisical/api/internal/domain/agentvault/agentvault/store"
	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

// ProjectMembership applies the checks every project type shares: another org's project is 403, a project of
// another type 400 and a non-member 403 ProjectMembershipNotFound, with the legacy messages.
type ProjectMembership interface {
	AssertAgentVaultMember(ctx context.Context, actor *auth.Identity, projectID string) error
}

// ActorGrants reads the roles and privileges an actor holds in a project, through its groups too.
type ActorGrants interface {
	ProjectGrants(ctx context.Context, actor accesscontrol.Actor, orgID uuid.UUID, projectID string) (accesscontrol.ActorGrants, error)
}

// Deps are what the service needs.
type Deps struct {
	Store       store.Store
	Membership  ProjectMembership
	ActorGrants ActorGrants
	Now         func() time.Time
}

// Service is the one place every Agent Vault permission check goes through.
type Service struct {
	logger *slog.Logger
	deps   *Deps
}

// New builds the service.
func New(logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger, deps: deps}
}

// Permission is what an actor may do in an Agent Vault project.
type Permission struct {
	Rules              *casl.Ability
	ReachesEveryBundle bool
	liveGroupIDs       []string
	holder             accesscontrol.Actor
}

// Can reports whether the actor may do action on subject.
func (p *Permission) Can(action, subject string) bool { return p.Rules.Can(action, subject, nil) }

// Assert refuses with the CASL message the TS backend gives.
func (p *Permission) Assert(action, subject string) error {
	if p.Can(action, subject) {
		return nil
	}
	return errutil.PermissionDenied(action, subject, []any{})
}

// Reachability is a permission plus what the actor reaches. An admin reaches everything.
type Reachability struct {
	*Permission
	models.Reach
}

// GrantedReachability adds what the actor holds grants on whatever its role, for checks on a grant itself.
type GrantedReachability struct {
	Reachability
	Held models.Reach
}

// GetPermission resolves the actor's Agent Vault permission in projectID.
func (s *Service) GetPermission(ctx context.Context, actor *auth.Identity, projectID string) (*Permission, error) {
	if err := s.deps.Membership.AssertAgentVaultMember(ctx, actor, projectID); err != nil {
		return nil, err
	}
	holder := grantHolder(ctx, actor, projectID)
	grants, err := s.deps.ActorGrants.ProjectGrants(ctx, holder, actor.OrgID, projectID)
	if err != nil {
		return nil, err
	}
	now := s.deps.Now()
	var rules []casl.Rule
	for _, grant := range grants.Active(now) {
		rules = append(rules, models.RulesFor(grant.IsBuiltIn(models.RoleAdmin))...)
	}
	ability, err := casl.NewAbility(rules)
	if err != nil {
		return nil, errutil.InternalServer("Failed to build Agent Vault permission").WithErrf("agentvault.GetPermission: %w", err)
	}
	reachesEveryBundle := false
	for _, slug := range models.RolesReachingEveryBundle {
		reachesEveryBundle = reachesEveryBundle || grants.HasActiveRole(slug, now)
	}
	var liveGroupIDs []string
	for _, membership := range grants.Memberships() {
		if membership.ViaGroup() && len(membership.ActiveRoles(now)) > 0 {
			liveGroupIDs = append(liveGroupIDs, membership.Actor().ID.String())
		}
	}
	return &Permission{Rules: ability, ReachesEveryBundle: reachesEveryBundle, liveGroupIDs: liveGroupIDs, holder: holder}, nil
}

// GetReachability resolves the permission and the bundles, services and skills the actor reaches.
func (s *Service) GetReachability(ctx context.Context, actor *auth.Identity, projectID string) (*Reachability, error) {
	permission, err := s.GetPermission(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if permission.ReachesEveryBundle {
		return &Reachability{Permission: permission, Reach: models.EverythingReach()}, nil
	}
	held, err := s.heldReach(ctx, permission, projectID)
	if err != nil {
		return nil, err
	}
	return &Reachability{Permission: permission, Reach: held}, nil
}

// GetGrantedReachability is GetReachability plus what the actor holds grants on, an admin included.
func (s *Service) GetGrantedReachability(ctx context.Context, actor *auth.Identity, projectID string) (*GrantedReachability, error) {
	permission, err := s.GetPermission(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	held, err := s.heldReach(ctx, permission, projectID)
	if err != nil {
		return nil, err
	}
	reach := held
	if permission.ReachesEveryBundle {
		reach = models.EverythingReach()
	}
	return &GrantedReachability{Reachability: Reachability{Permission: permission, Reach: reach}, Held: held}, nil
}

func (s *Service) heldReach(ctx context.Context, permission *Permission, projectID string) (models.Reach, error) {
	if !permission.holder.IsPrincipal() {
		return models.Reach{}, nil
	}
	grants, err := s.deps.Store.ListResourceGrants(ctx, projectID, permission.holder.ID, models.GrantResourceTypes)
	if err != nil {
		return models.Reach{}, err
	}
	return models.HeldGrants(grants, permission.liveGroupIDs), nil
}

// grantHolder is the actor whose grants apply: a user assuming another actor's privileges in this project holds
// that actor's.
func grantHolder(ctx context.Context, actor *auth.Identity, projectID string) accesscontrol.Actor {
	actorType, actorID := actor.Actor, actor.ActorID
	if assumed := auth.AssumedPrivilegeFromContext(ctx); assumed != nil &&
		actorType == auth.ActorTypeUser && actorID == assumed.RequesterID && projectID == assumed.ProjectID {
		actorType, actorID = assumed.ActorType, assumed.ActorID
	}
	switch actorType {
	case auth.ActorTypeUser:
		return accesscontrol.Actor{Kind: accesscontrol.ActorUser, ID: actorID}
	case auth.ActorTypeIdentity:
		return accesscontrol.Actor{Kind: accesscontrol.ActorIdentity, ID: actorID}
	}
	return accesscontrol.Actor{Kind: accesscontrol.ActorKind(actorType), ID: actorID}
}
