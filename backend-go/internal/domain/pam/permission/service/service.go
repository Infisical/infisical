// Package service answers every PAM resource permission question: what an actor may do on a folder or account,
// and which folders and accounts grant an action. PAM roles are evaluated nowhere else.
// Spec: backend/src/domains/pam/pam/ce/services/pam-permission/service.ts and
// backend/src/domains/platform/projects/ce/services/project-resource-permission/service.ts.
package service

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/permission/models"
	"github.com/infisical/api/internal/domain/pam/permission/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type Deps struct {
	Store store.Store
	// Now defaults to time.Now.
	Now func() time.Time
}

type Service struct {
	deps *Deps
}

func New(deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{deps: deps}
}

// Caller is the request's actor as PAM permission sees it.
type Caller struct {
	Actor models.Actor
	OrgID uuid.UUID
	// Delegated is set for an OAuth-delegated user token; PAM grants such a token nothing.
	Delegated bool
}

func CallerFrom(id *auth.Identity) (Caller, error) {
	var kind models.ActorKind
	switch id.Actor {
	case auth.ActorTypeUser:
		kind = models.ActorUser
	case auth.ActorTypeIdentity:
		kind = models.ActorIdentity
	default:
		return Caller{}, errutil.Forbidden("Actor type %s cannot access Privileged Access Manager", id.Actor)
	}
	return Caller{Actor: models.Actor{Kind: kind, ID: id.ActorID}, OrgID: id.OrgID, Delegated: id.AuthMode == auth.AuthModeOAuth}, nil
}

func resources(folderID, accountID string) []models.Resource {
	var rs []models.Resource
	if folderID != "" {
		rs = append(rs, models.Resource{Type: models.ResourceFolder, ID: folderID})
	}
	if accountID != "" {
		rs = append(rs, models.Resource{Type: models.ResourceAccount, ID: accountID})
	}
	return rs
}

// GetPermission is the actor's folder and account roles combined. A product admin holds nothing on a resource it
// has no role on, but is told apart from a non-member by IsProjectAdmin.
func (s *Service) GetPermission(ctx context.Context, caller Caller, projectID, folderID, accountID string) (*models.Permission, error) {
	if caller.Delegated {
		return models.NoPermission(), nil
	}
	access, err := s.deps.Store.FindProjectAccess(ctx, caller.OrgID, projectID, caller.Actor)
	if err != nil {
		return nil, err
	}
	if access == nil {
		member, err := s.deps.Store.IsOrgMember(ctx, caller.OrgID, caller.Actor)
		if err != nil {
			return nil, err
		}
		if !member {
			return nil, errutil.Forbidden("You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.",
				caller.OrgID, caller.Actor.Kind).WithName("PermissionDenied")
		}
	}
	now := s.deps.Now()
	isProjectAdmin := access != nil && access.IsAdmin(now)
	hasProjectRole := access != nil && access.HasActiveRole(now)

	wanted := resources(folderID, accountID)
	var held []models.ActorMembership
	if len(wanted) > 0 {
		if held, err = s.deps.Store.ListResourceMemberships(ctx, projectID, []models.Actor{caller.Actor}, wanted); err != nil {
			return nil, err
		}
	}
	var memberships []models.Membership
	for _, h := range held {
		if h.Membership.IsActive {
			memberships = append(memberships, h.Membership)
		}
	}
	if len(memberships) > 0 || (isProjectAdmin && hasProjectRole) {
		return models.NewPermission(isProjectAdmin, memberships, now)
	}
	resourceType := models.ResourceFolder
	if len(wanted) > 0 {
		resourceType = wanted[len(wanted)-1].Type
	}
	return nil, notMember(resourceType)
}

func notMember(t models.ResourceType) error {
	return errutil.Forbidden("You are not a member of this %s.", t).WithName("PermissionDenied")
}

// AssertAccountAccess checks action on an account together with its folder. A folder member with no account role,
// whose folder roles don't allow the action, gets the account non-member error, as when checking the account alone.
func (s *Service) AssertAccountAccess(ctx context.Context, caller Caller, projectID, accountID, folderID string, action models.Action) error {
	permission, err := s.GetPermission(ctx, caller, projectID, folderID, accountID)
	if err != nil {
		return err
	}
	if folderID != "" && !permission.IsProjectAdmin() && len(permission.Memberships()) > 0 && !permission.Can(action) {
		onAccount := false
		for _, m := range permission.Memberships() {
			if m.ResourceID == accountID {
				onAccount = true
			}
		}
		if !onAccount {
			return notMember(models.ResourceAccount)
		}
	}
	return permission.Assert(action)
}

// CanAccessAccount is AssertAccountAccess as a boolean; only a permission refusal reads as false.
func (s *Service) CanAccessAccount(ctx context.Context, caller Caller, projectID, accountID, folderID string, action models.Action) (bool, error) {
	err := s.AssertAccountAccess(ctx, caller, projectID, accountID, folderID, action)
	var e *errutil.Error
	if errors.As(err, &e) && e.Name == "PermissionDenied" {
		return false, nil
	}
	return err == nil, err
}

// ResourceIDs are the folders and accounts whose roles satisfy a filter, in the order the memberships were created.
type ResourceIDs struct {
	FolderIDs  []string
	AccountIDs []string
}

func (r *ResourceIDs) add(m models.Membership) {
	ids := &r.AccountIDs
	if m.ResourceType == models.ResourceFolder {
		ids = &r.FolderIDs
	}
	for _, id := range *ids {
		if id == m.ResourceID {
			return
		}
	}
	*ids = append(*ids, m.ResourceID)
}

// ResourceIDsWithActions includes roles held through groups. The product admin gets nothing it has no role on.
func (s *Service) ResourceIDsWithActions(ctx context.Context, caller Caller, projectID string, filter models.ActionFilter) (ResourceIDs, error) {
	byActor, err := s.ResourceIDsWithActionsForActors(ctx, []models.Actor{caller.Actor}, projectID, filter)
	if err != nil {
		return ResourceIDs{}, err
	}
	return byActor[caller.Actor.Key()], nil
}

// ResourceIDsWithActionsForActors is keyed by Actor.Key.
func (s *Service) ResourceIDsWithActionsForActors(ctx context.Context, actors []models.Actor, projectID string, filter models.ActionFilter) (map[string]ResourceIDs, error) {
	byActor := make(map[string]ResourceIDs, len(actors))
	for _, a := range actors {
		byActor[a.Key()] = ResourceIDs{}
	}
	if len(actors) == 0 {
		return byActor, nil
	}
	held, err := s.deps.Store.ListResourceMemberships(ctx, projectID, actors, nil)
	if err != nil {
		return nil, err
	}
	now := s.deps.Now()
	for _, h := range held {
		if h.Membership.ResourceID == "" || !grantsFilter(h.Membership, filter, now) {
			continue
		}
		ids := byActor[h.Actor.Key()]
		ids.add(h.Membership)
		byActor[h.Actor.Key()] = ids
	}
	return byActor, nil
}

func grantsFilter(m models.Membership, filter models.ActionFilter, now time.Time) bool {
	for _, role := range m.ActiveRoles(now) {
		if filter.Allows(role.Slug) {
			return true
		}
	}
	return false
}

// AccountRef is an account and the folder it sits in, if any.
type AccountRef struct {
	ID       string
	FolderID string
}

func (a AccountRef) resources() []models.Resource { return resources(a.FolderID, a.ID) }

// LaunchAccessRemaining is how long the actor may still launch sessions on the account through its account or
// folder roles: nil when a granting role is permanent, zero when none grants it.
func (s *Service) LaunchAccessRemaining(ctx context.Context, actor models.Actor, projectID string, account AccountRef) (*time.Duration, error) {
	held, err := s.deps.Store.ListResourceMemberships(ctx, projectID, []models.Actor{actor}, account.resources())
	if err != nil {
		return nil, err
	}
	now := s.deps.Now()
	var remaining time.Duration
	granted := false
	for _, h := range held {
		for _, role := range h.Membership.ActiveRoles(now) {
			if !models.SlugAllows(role.Slug, models.ActionLaunchSessions) {
				continue
			}
			granted = true
			if !role.IsTemporary {
				return nil, nil
			}
			if left := role.EndsAt.Sub(now); left > remaining {
				remaining = left
			}
		}
	}
	if !granted {
		remaining = 0
	}
	return &remaining, nil
}

// AccountPermissionRules packs what the actor may do on each account, folder roles first, in one read.
func (s *Service) AccountPermissionRules(ctx context.Context, caller Caller, projectID string, accounts []AccountRef) (map[string][][]string, error) {
	rules := make(map[string][][]string, len(accounts))
	if len(accounts) == 0 {
		return rules, nil
	}
	held, err := s.deps.Store.ListResourceMemberships(ctx, projectID, []models.Actor{caller.Actor}, nil)
	if err != nil {
		return nil, err
	}
	now := s.deps.Now()
	rulesOn := func(t models.ResourceType, id string) [][]string {
		var packed [][]string
		for _, h := range held {
			if h.Membership.ResourceType != t || h.Membership.ResourceID != id {
				continue
			}
			for _, role := range h.Membership.ActiveRoles(now) {
				if r, err := models.ParseResourceRole(role.Slug); err == nil {
					packed = append(packed, models.PackRole(r))
				}
			}
		}
		return packed
	}
	for _, a := range accounts {
		packed := [][]string{}
		if a.FolderID != "" {
			packed = append(packed, rulesOn(models.ResourceFolder, a.FolderID)...)
		}
		rules[a.ID] = append(packed, rulesOn(models.ResourceAccount, a.ID)...)
	}
	return rules, nil
}
