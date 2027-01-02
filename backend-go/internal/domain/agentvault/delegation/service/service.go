// Package service decides which users a machine identity may start Agent Vault sessions on behalf of.
// Spec: backend/src/ee/services/agent-vault-delegation/agent-vault-delegation-service.ts.
package service

import (
	"context"
	"log/slog"
	"slices"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	avservice "github.com/infisical/api/internal/domain/agentvault/agentvault/service"
	"github.com/infisical/api/internal/domain/agentvault/delegation/models"
	"github.com/infisical/api/internal/domain/agentvault/delegation/store"
	member "github.com/infisical/api/internal/domain/agentvault/member/models"
	memberstore "github.com/infisical/api/internal/domain/agentvault/member/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Permissions interface {
	GetPermission(ctx context.Context, actor *auth.Identity, projectID string) (*avservice.Permission, error)
}

// Reaches reads what another user or identity reaches in the project, the way a session minted for them would.
// One who isn't a member reaches nothing.
type Reaches interface {
	ReachOf(ctx context.Context, requester *auth.Identity, projectID string, actorType auth.ActorType, actorID string) (avmodels.Reach, error)
}

// Candidates lists the project's members a delegation doesn't name yet.
type Candidates interface {
	ListMembers(ctx context.Context, f memberstore.ListFilter) ([]member.Member, int, error)
}

type Stores struct {
	Delegations store.Store
}

type Deps struct {
	Delegations store.Store
	Tx          pgtx.Runner[Stores]
	Access      Permissions
	Reaches     Reaches
	Candidates  Candidates
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

// Detail is a delegation with what a session on each subject's behalf couldn't use.
type Detail struct {
	models.View
	UserMissing  []models.Missing
	GroupMissing []models.Missing
	Missing      models.Missing
}

// Target names the identity and project a request is about.
type Target struct {
	ProjectID  string
	IdentityID string
}

// checkIdentity: managing a delegation is managing the identity, which in Agent Vault only the admin role can do.
func (s *Service) checkIdentity(ctx context.Context, actor *auth.Identity, projectID, action string) (*avservice.Permission, error) {
	permission, err := s.deps.Access.GetPermission(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	return permission, permission.Assert(action, avmodels.SubIdentity)
}

func withNothingMissing(v models.View) *Detail {
	d := &Detail{View: v, UserMissing: make([]models.Missing, len(v.Users)), GroupMissing: make([]models.Missing, len(v.Groups)),
		Missing: models.NothingMissing()}
	for i := range d.UserMissing {
		d.UserMissing[i] = models.NothingMissing()
	}
	for i := range d.GroupMissing {
		d.GroupMissing[i] = models.NothingMissing()
	}
	return d
}

// WithMissingAccess works out what the identity can't use on each subject's behalf. All-members covers admins, who
// reach everything, so there the delegation's own answer is what an admin would miss.
func (s *Service) WithMissingAccess(ctx context.Context, actor *auth.Identity, projectID string, v models.View) (*Detail, error) {
	identity, err := s.deps.Reaches.ReachOf(ctx, actor, projectID, auth.ActorTypeIdentity, v.MachineIdentity.ID)
	if err != nil {
		return nil, err
	}
	if identity.AccessBundles.All {
		return withNothingMissing(v), nil
	}
	catalog, err := s.deps.Delegations.Catalog(ctx, projectID)
	if err != nil {
		return nil, err
	}
	groupIDs := make([]string, len(v.Groups))
	for i, g := range v.Groups {
		groupIDs[i] = g.ID
	}
	groupReaches, err := s.deps.Delegations.GroupReaches(ctx, projectID, groupIDs)
	if err != nil {
		return nil, err
	}
	missing := models.NewMissingAccess(catalog, identity)
	d := &Detail{View: v, UserMissing: make([]models.Missing, len(v.Users)), GroupMissing: make([]models.Missing, len(v.Groups))}
	for i, u := range v.Users {
		reach, err := s.deps.Reaches.ReachOf(ctx, actor, projectID, auth.ActorTypeUser, u.ID)
		if err != nil {
			return nil, err
		}
		d.UserMissing[i] = missing.Of(reach)
	}
	for i, g := range v.Groups {
		reach, ok := groupReaches[g.ID]
		if !ok {
			d.GroupMissing[i] = models.NothingMissing()
			continue
		}
		d.GroupMissing[i] = missing.Of(reach)
	}
	if v.Scope == models.ScopeAllMembers {
		d.Missing = missing.Of(avmodels.EverythingReach())
		return d, nil
	}
	subjects := slices.Concat(d.UserMissing, d.GroupMissing)
	pick := func(of func(models.Missing) []models.Item) [][]models.Item {
		out := make([][]models.Item, len(subjects))
		for i, m := range subjects {
			out[i] = of(m)
		}
		return out
	}
	d.Missing = models.Missing{
		AccessBundles: models.AnyOf(missing.Lacking(), pick(func(m models.Missing) []models.Item { return m.AccessBundles })),
		Services:      models.AnyOf(catalog.Services, pick(func(m models.Missing) []models.Item { return m.Services })),
		Skills:        models.AnyOf(catalog.Skills, pick(func(m models.Missing) []models.Item { return m.Skills })),
	}
	return d, nil
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, projectID string, identityIDs []string, page store.Page) ([]models.View, int, error) {
	if _, err := s.checkIdentity(ctx, actor, projectID, avmodels.ActionRead); err != nil {
		return nil, 0, err
	}
	return s.deps.Delegations.FindViews(ctx, projectID, identityIDs, page)
}

// Get lets an identity read its own, so an orchestrator can check what it was allowed before it acts. What's missing
// is shown only to someone who can see every bundle's grants: the identity was never granted those bundles.
func (s *Service) Get(ctx context.Context, actor *auth.Identity, t Target) (*Detail, error) {
	permission, err := s.deps.Access.GetPermission(ctx, actor, t.ProjectID)
	if err != nil {
		return nil, err
	}
	isSelf := actor.Actor == auth.ActorTypeIdentity && actor.ActorID.String() == t.IdentityID
	if !isSelf {
		if err := permission.Assert(avmodels.ActionRead, avmodels.SubIdentity); err != nil {
			return nil, err
		}
	}
	views, _, err := s.deps.Delegations.FindViews(ctx, t.ProjectID, []string{t.IdentityID}, store.Page{})
	if err != nil {
		return nil, err
	}
	if len(views) == 0 {
		return nil, errutil.NotFound("%s", models.NoDelegationMessage(t.IdentityID))
	}
	if !permission.Can(avmodels.ActionManageMembers, avmodels.SubAccessBundles) {
		return withNothingMissing(views[0]), nil
	}
	return s.WithMissingAccess(ctx, actor, t.ProjectID, views[0])
}

// assertSubjects: a subject is named by its own project membership, one of the rows the write holds locked.
func assertSubjects(ctx context.Context, st Stores, projectID string, userIDs, groupIDs []string, memberships []models.Membership) error {
	missingGroups := []string{}
	for _, id := range groupIDs {
		if !slices.ContainsFunc(memberships, func(m models.Membership) bool { return m.GroupID != nil && *m.GroupID == id }) {
			missingGroups = append(missingGroups, id)
		}
	}
	if len(missingGroups) > 0 {
		return errutil.BadRequest("%s", models.MissingGroupsMessage(missingGroups))
	}
	missingUsers := []string{}
	for _, id := range userIDs {
		if !slices.ContainsFunc(memberships, func(m models.Membership) bool { return m.UserID != nil && *m.UserID == id }) {
			missingUsers = append(missingUsers, id)
		}
	}
	if len(missingUsers) == 0 {
		return nil
	}
	through, err := st.Delegations.UsersInProjectThroughGroup(ctx, projectID, missingUsers)
	if err != nil {
		return err
	}
	var viaGroup, strangers []string
	for _, id := range missingUsers {
		if through[id] {
			viaGroup = append(viaGroup, id)
		} else {
			strangers = append(strangers, id)
		}
	}
	return errutil.BadRequest("%s", models.MissingUsersMessage(viaGroup, strangers))
}

func (s *Service) lockIdentity(ctx context.Context, st Stores, t Target, userIDs, groupIDs []string) ([]models.Membership, models.Membership, error) {
	memberships, err := st.Delegations.LockMemberships(ctx, t.ProjectID, t.IdentityID, userIDs, groupIDs)
	if err != nil {
		return nil, models.Membership{}, err
	}
	identity, ok := models.IdentityMembership(memberships, t.IdentityID)
	if !ok {
		return nil, models.Membership{}, errutil.NotFound("%s", models.NotInProjectMessage(t.IdentityID))
	}
	return memberships, identity, nil
}

func viewOf(ctx context.Context, st Stores, t Target) (*models.View, error) {
	views, _, err := st.Delegations.FindViews(ctx, t.ProjectID, []string{t.IdentityID}, store.Page{})
	if err != nil || len(views) == 0 {
		return nil, err
	}
	return &views[0], nil
}

// Set replaces the whole delegation: a subject left out is no longer covered. Rows that stay keep their addedAt.
func (s *Service) Set(ctx context.Context, actor *auth.Identity, t Target, scope models.Scope, userIDs, groupIDs []string) (*models.View, error) {
	if _, err := s.checkIdentity(ctx, actor, t.ProjectID, avmodels.ActionEdit); err != nil {
		return nil, err
	}
	if scope != models.ScopeSelected {
		userIDs, groupIDs = []string{}, []string{}
	}
	var written *models.View
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		memberships, identity, err := s.lockIdentity(ctx, st, t, userIDs, groupIDs)
		if err != nil {
			return err
		}
		if err := assertSubjects(ctx, st, t.ProjectID, userIDs, groupIDs, memberships); err != nil {
			return err
		}
		if _, err := st.Delegations.LockForIdentity(ctx, t.ProjectID, t.IdentityID); err != nil {
			return err
		}
		if err := st.Delegations.DeleteIfNamesNoOne(ctx, t.ProjectID, t.IdentityID); err != nil {
			return err
		}
		row, err := st.Delegations.UpsertScope(ctx, t.ProjectID, t.IdentityID, identity.ID, scope)
		if err != nil {
			return err
		}
		wanted := models.Naming(memberships, userIDs, groupIDs)
		existing, err := st.Delegations.SubjectMembershipIDs(ctx, row.ID)
		if err != nil {
			return err
		}
		stale := []string{}
		for id, membershipID := range existing {
			if !slices.Contains(wanted, membershipID) {
				stale = append(stale, id)
			}
		}
		if len(stale) > 0 {
			if err := st.Delegations.DeleteSubjects(ctx, stale); err != nil {
				return err
			}
		}
		if _, err := st.Delegations.InsertSubjects(ctx, row.ID, wanted); err != nil {
			return err
		}
		written, err = viewOf(ctx, st, t)
		return err
	})
	if err != nil {
		return nil, err
	}
	return written, nil
}

// AddSubjects adds to what the delegation names rather than replacing it, creating a selected one if the identity
// has none. isChanged is false when every subject was already named.
func (s *Service) AddSubjects(ctx context.Context, actor *auth.Identity, t Target, userIDs, groupIDs []string) (*models.View, bool, error) {
	if _, err := s.checkIdentity(ctx, actor, t.ProjectID, avmodels.ActionEdit); err != nil {
		return nil, false, err
	}
	refuseAllMembers := func(row *models.Row) error {
		if row != nil && row.Scope == models.ScopeAllMembers {
			return errutil.BadRequest("%s", models.AlreadyAllMembersMessage(t.IdentityID))
		}
		return nil
	}
	var written *models.View
	var changed bool
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		memberships, identity, err := s.lockIdentity(ctx, st, t, userIDs, groupIDs)
		if err != nil {
			return err
		}
		if err := assertSubjects(ctx, st, t.ProjectID, userIDs, groupIDs, memberships); err != nil {
			return err
		}
		current, err := st.Delegations.LockForIdentity(ctx, t.ProjectID, t.IdentityID)
		if err != nil {
			return err
		}
		if err := refuseAllMembers(current); err != nil {
			return err
		}
		if err := st.Delegations.DeleteIfNamesNoOne(ctx, t.ProjectID, t.IdentityID); err != nil {
			return err
		}
		if err := st.Delegations.InsertSelectedIfMissing(ctx, t.ProjectID, t.IdentityID, identity.ID); err != nil {
			return err
		}
		// With no row there was nothing to lock above, so a save can have created one since.
		row, err := st.Delegations.LockForIdentity(ctx, t.ProjectID, t.IdentityID)
		if err != nil {
			return err
		}
		if row == nil {
			return errutil.NotFound("%s", models.NoDelegationMessage(t.IdentityID))
		}
		if err := refuseAllMembers(row); err != nil {
			return err
		}
		added, err := st.Delegations.InsertSubjects(ctx, row.ID, models.Naming(memberships, userIDs, groupIDs))
		if err != nil {
			return err
		}
		if added > 0 {
			if err := st.Delegations.MarkChanged(ctx, row.ID); err != nil {
				return err
			}
		}
		changed = added > 0
		written, err = viewOf(ctx, st, t)
		return err
	})
	if err != nil {
		return nil, false, err
	}
	return written, changed, nil
}

// Removal is what RemoveSubjects changed. After is nil when the last subject left, which reads as no delegation.
type Removal struct {
	Before    models.View
	After     *models.View
	IsChanged bool
}

func (s *Service) RemoveSubjects(ctx context.Context, actor *auth.Identity, t Target, userIDs, groupIDs []string) (*Removal, error) {
	if _, err := s.checkIdentity(ctx, actor, t.ProjectID, avmodels.ActionEdit); err != nil {
		return nil, err
	}
	var out *Removal
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if _, _, err := s.lockIdentity(ctx, st, t, nil, nil); err != nil {
			return err
		}
		current, err := st.Delegations.LockForIdentity(ctx, t.ProjectID, t.IdentityID)
		if err != nil || current == nil {
			return err
		}
		before, err := viewOf(ctx, st, t)
		if err != nil || before == nil {
			return err
		}
		if current.Scope == models.ScopeAllMembers {
			return errutil.BadRequest("%s", models.NothingToRemoveMessage(t.IdentityID))
		}
		removed, err := st.Delegations.RemoveSubjectsByActors(ctx, current.ID, userIDs, groupIDs)
		if err != nil {
			return err
		}
		if removed > 0 {
			if err := st.Delegations.MarkChanged(ctx, current.ID); err != nil {
				return err
			}
		}
		after, err := viewOf(ctx, st, t)
		if err != nil {
			return err
		}
		out = &Removal{Before: *before, After: after, IsChanged: removed > 0}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if out == nil {
		return nil, errutil.NotFound("%s", models.NoDelegationMessage(t.IdentityID))
	}
	return out, nil
}

// Available lists the project's users and groups the delegation doesn't name yet.
func (s *Service) Available(ctx context.Context, actor *auth.Identity, t Target, kind *member.Type, search string, limit, offset int) ([]member.Member, int, error) {
	if _, err := s.checkIdentity(ctx, actor, t.ProjectID, avmodels.ActionRead); err != nil {
		return nil, 0, err
	}
	membershipID, err := s.deps.Delegations.IdentityMembershipID(ctx, t.ProjectID, t.IdentityID)
	if err != nil {
		return nil, 0, err
	}
	if membershipID == "" {
		return nil, 0, errutil.NotFound("%s", models.NotInProjectMessage(t.IdentityID))
	}
	current, err := s.deps.Delegations.FindForIdentity(ctx, t.ProjectID, t.IdentityID)
	if err != nil {
		return nil, 0, err
	}
	types := []member.Type{member.TypeUser, member.TypeGroup}
	if kind != nil {
		types = []member.Type{*kind}
	}
	f := memberstore.ListFilter{ProjectID: t.ProjectID, OrgID: actor.OrgID.String(), Types: types, Search: search, Limit: limit, Offset: offset}
	if current != nil {
		f.ExcludeDelegationID = current.ID
	}
	return s.deps.Candidates.ListMembers(ctx, f)
}

// Delete reports only the delegation this call removed, so two concurrent deletes audit one deletion.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, t Target) (*models.View, error) {
	if _, err := s.checkIdentity(ctx, actor, t.ProjectID, avmodels.ActionEdit); err != nil {
		return nil, err
	}
	var deleted *models.View
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if _, _, err := s.lockIdentity(ctx, st, t, nil, nil); err != nil {
			return err
		}
		if _, err := st.Delegations.LockForIdentity(ctx, t.ProjectID, t.IdentityID); err != nil {
			return err
		}
		v, err := viewOf(ctx, st, t)
		if err != nil || v == nil {
			return err
		}
		removed, err := st.Delegations.Delete(ctx, v.ID)
		if removed {
			deleted = v
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, errutil.NotFound("%s", models.NoDelegationMessage(t.IdentityID))
	}
	return deleted, nil
}
