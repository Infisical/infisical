package service

import (
	"context"
	"slices"

	"github.com/google/uuid"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	avservice "github.com/infisical/api/internal/domain/agentvault/agentvault/service"
	"github.com/infisical/api/internal/domain/agentvault/member/models"
	"github.com/infisical/api/internal/domain/agentvault/member/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// PrivilegeSystem says which privilege system bounds a role change in the organization.
type PrivilegeSystem interface {
	UsesNewPrivilegeSystem(ctx context.Context, orgID uuid.UUID) (bool, error)
}

// Stores are the stores a membership change writes in one transaction.
type Stores struct{ Members store.Store }

// IDs names actors by id, and for an add also by email or username.
type IDs struct {
	UserIDs            []string
	GroupIDs           []string
	MachineIdentityIDs []string
	Emails             []string
}

func (ids IDs) types() []models.Type {
	var types []models.Type
	if len(ids.UserIDs) > 0 || len(ids.Emails) > 0 {
		types = append(types, models.TypeUser)
	}
	if len(ids.GroupIDs) > 0 {
		types = append(types, models.TypeGroup)
	}
	if len(ids.MachineIdentityIDs) > 0 {
		types = append(types, models.TypeMachineIdentity)
	}
	if len(types) == 0 {
		return models.AllTypes
	}
	return types
}

type change int

const (
	changeAdd change = iota
	changeEdit
	changeRemove
)

var changeAction = map[change]string{changeAdd: avmodels.ActionCreate, changeEdit: avmodels.ActionEdit, changeRemove: avmodels.ActionDelete}

// roleAssignmentFields are what an assign-role condition can match on for each kind, as Secrets Management's
// membership routes check them.
func roleAssignmentFields(actor models.Ref, name *models.Name) map[string]any {
	switch actor.Type {
	case models.TypeUser:
		if name != nil && name.Email != nil {
			return map[string]any{"userEmail": *name.Email}
		}
		return map[string]any{}
	case models.TypeGroup:
		if name != nil {
			return map[string]any{"groupName": name.Name}
		}
		return map[string]any{}
	case models.TypeMachineIdentity:
	}
	return map[string]any{"identityId": actor.ID}
}

// ChangeResult is what a change did: the members it wrote and the actors it left as they were.
type ChangeResult[T any] struct {
	Members []T
	Skipped []models.NamedRef
}

func (s *Service) checkCanChange(ctx context.Context, actor *auth.Identity, projectID string, c change, types []models.Type) (*avservice.Permission, error) {
	permission, err := s.deps.Access.GetPermission(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	for _, t := range types {
		if err := permission.Assert(changeAction[c], subjectOf[t]); err != nil {
			return nil, err
		}
	}
	return permission, nil
}

func validRole(role string) error {
	if err := models.ValidRole(role); err != nil {
		return errutil.BadRequest("%s", err.Error())
	}
	return nil
}

func isSelf(actor models.Ref, caller *auth.Identity) bool {
	return (actor.Type == models.TypeUser && caller.Actor == auth.ActorTypeUser && actor.ID == caller.ActorID.String()) ||
		(actor.Type == models.TypeMachineIdentity && caller.Actor == auth.ActorTypeIdentity && actor.ID == caller.ActorID.String())
}

// resolveNamed names each actor once. Emails and usernames match a username, then an SSO alias in the org.
func (s *Service) resolveNamed(ctx context.Context, orgID string, ids IDs) ([]models.NamedRef, error) {
	var out []models.NamedRef
	seen := map[string]bool{}
	add := func(t models.Type, id, identifier string) {
		r := models.Ref{Type: t, ID: id}
		if !seen[r.Key()] {
			seen[r.Key()] = true
			out = append(out, models.NamedRef{Ref: r, Identifier: identifier})
		}
	}
	for _, id := range ids.UserIDs {
		add(models.TypeUser, id, id)
	}
	for _, id := range ids.GroupIDs {
		add(models.TypeGroup, id, id)
	}
	for _, id := range ids.MachineIdentityIDs {
		add(models.TypeMachineIdentity, id, id)
	}
	if len(ids.Emails) == 0 {
		return out, nil
	}
	byEmail, err := s.deps.Members.UserIDsByUsername(ctx, ids.Emails)
	if err != nil {
		return nil, err
	}
	var unmatched []string
	for _, email := range ids.Emails {
		if _, ok := byEmail[email]; !ok {
			unmatched = append(unmatched, email)
		}
	}
	if len(unmatched) > 0 {
		aliased, err := s.deps.Members.UsersByAlias(ctx, orgID, unmatched)
		if err != nil {
			return nil, err
		}
		var ambiguous []string
		for _, identifier := range unmatched {
			switch users := aliased[identifier]; {
			case len(users) > 1:
				ambiguous = append(ambiguous, identifier)
			case len(users) == 1:
				byEmail[identifier] = users[0]
			}
		}
		if len(ambiguous) > 0 {
			return nil, errutil.BadRequest("Identifier(s) %s match more than one SSO account in this organization. Use the user's email address instead, or contact support to resolve the duplicate.", models.Quoted(ambiguous))
		}
	}
	var unresolved []string
	for _, email := range ids.Emails {
		if _, ok := byEmail[email]; !ok {
			unresolved = append(unresolved, email)
		}
	}
	if len(unresolved) > 0 {
		return nil, errutil.BadRequest("Cannot add %s to this project because they are not a member of this organization. Invite them first.", models.Quoted(unresolved))
	}
	for _, email := range ids.Emails {
		add(models.TypeUser, byEmail[email], email)
	}
	return out, nil
}

func (s *Service) names(ctx context.Context, actors []models.Ref) (map[string]models.Name, error) {
	if len(actors) == 0 {
		return map[string]models.Name{}, nil
	}
	return s.deps.Members.ActorNames(ctx, actors)
}

func nameOf(names map[string]models.Name, actor models.Ref) *models.Name {
	if n, ok := names[actor.Key()]; ok {
		return &n
	}
	return nil
}

func (s *Service) assertAddable(ctx context.Context, actors []models.NamedRef, orgID, projectID string) error {
	standing, err := s.deps.Members.OrgStanding(ctx, orgID, models.RefsOf(actors))
	if err != nil {
		return err
	}
	refusal := models.CheckAddable(actors, *standing, projectID)
	switch {
	case refusal == nil:
		return nil
	case len(refusal.MissingGroups) > 0:
		return errutil.NotFound("Group(s) %s not found", models.Quoted(refusal.MissingGroups))
	case len(refusal.MissingIdentities) > 0:
		return errutil.NotFound("Machine identity(s) %s not found", models.Quoted(refusal.MissingIdentities))
	case len(refusal.ForeignIdentities) > 0:
		return errutil.BadRequest("Machine identity(s) %s belong to another project and cannot be given access to this project", models.Quoted(refusal.ForeignIdentities))
	}
	// Only the deactivated are named: they are in this org, and the name lookup is not org-scoped.
	names, err := s.names(ctx, models.RefsOf(refusal.Deactivated))
	if err != nil {
		return err
	}
	return errutil.BadRequest("%s", refusal.OrgMessage(func(a models.NamedRef) string {
		if n, ok := names[a.Key()]; ok {
			return n.Name
		}
		return a.Identifier
	}))
}

type boundaryEntry struct {
	actor models.Ref
	roles []string
}

// assertRoleBoundary takes assign-role on each member's kind, and on the legacy privilege system every permission of
// each role involved: the change actions alone would let a role that only manages identities promote an admin.
func (s *Service) assertRoleBoundary(ctx context.Context, actor *auth.Identity, permission *avservice.Permission, entries []boundaryEntry, message string) error {
	if len(entries) == 0 {
		return nil
	}
	usesNew, err := s.deps.Privileges.UsesNewPrivilegeSystem(ctx, actor.OrgID)
	if err != nil {
		return err
	}
	refs := make([]models.Ref, len(entries))
	for i, e := range entries {
		refs[i] = e.actor
	}
	names, err := s.names(ctx, refs)
	if err != nil {
		return err
	}
	bounded := casl.NewActorPermission(permission.Rules, usesNew)
	for _, e := range entries {
		var targets []casl.RolePermission
		for _, role := range e.roles {
			if role == models.RoleNoAccess {
				continue
			}
			ability, err := casl.NewAbility(avmodels.RulesFor(role == avmodels.RoleAdmin))
			if err != nil {
				return errutil.InternalServer("Failed to build Agent Vault role permission").WithErrf("member.assertRoleBoundary: %w", err)
			}
			targets = append(targets, casl.RolePermission{Permission: ability, RoleSlug: role})
		}
		check := casl.BoundsCheck{
			Actions: []string{avmodels.ActionAssignRole, avmodels.ActionGrantPrivileges},
			Subject: subjectOf[e.actor.Type],
			Fields:  roleAssignmentFields(e.actor, nameOf(names, e.actor)),
			Message: message,
		}
		if err := bounded.AssertOutranks(check, targets); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) currentRoles(ctx context.Context, projectID string, actors []models.Ref) ([]boundaryEntry, error) {
	memberships, err := s.deps.Members.FindMemberships(ctx, projectID, actors)
	if err != nil {
		return nil, err
	}
	var entries []boundaryEntry
	for _, a := range actors {
		if m, ok := memberships[a.Key()]; ok {
			entries = append(entries, boundaryEntry{actor: a, roles: m.Roles})
		}
	}
	return entries, nil
}

func withRole(actors []models.Ref, role string) []boundaryEntry {
	entries := make([]boundaryEntry, len(actors))
	for i, a := range actors {
		entries[i] = boundaryEntry{actor: a, roles: []string{role}}
	}
	return entries
}

// assertRetainsAdmin refuses a change that would leave the project without a live admin. One check covers the whole
// batch: checked per actor, two admins would each pass on the other still standing.
func assertRetainsAdmin(ctx context.Context, st store.Store, projectID string, membershipIDs []string) error {
	if err := st.LockAdmins(ctx, projectID); err != nil {
		return err
	}
	remaining, err := st.CountLiveAdmins(ctx, projectID, membershipIDs, true)
	if err != nil || remaining > 0 {
		return err
	}
	removing, err := st.CountLiveAdmins(ctx, projectID, membershipIDs, false)
	if err != nil {
		return err
	}
	if removing > 0 {
		return errutil.BadRequest("This project must keep at least one admin")
	}
	return nil
}

// Add gives actors named by id, email or username the role in the project. Actors who are already members are skipped.
func (s *Service) Add(ctx context.Context, actor *auth.Identity, projectID, role string, ids IDs) (*ChangeResult[models.Written], error) {
	permission, err := s.checkCanChange(ctx, actor, projectID, changeAdd, ids.types())
	if err != nil {
		return nil, err
	}
	if err := validRole(role); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	named, err := s.resolveNamed(ctx, orgID, ids)
	if err != nil {
		return nil, err
	}
	if err := s.assertAddable(ctx, named, orgID, projectID); err != nil {
		return nil, err
	}
	refs := models.RefsOf(named)
	if err := s.assertRoleBoundary(ctx, actor, permission, withRole(refs, role), "Failed to add the member with this role"); err != nil {
		return nil, err
	}
	names, err := s.names(ctx, refs)
	if err != nil {
		return nil, err
	}
	result := &ChangeResult[models.Written]{Members: []models.Written{}, Skipped: []models.NamedRef{}}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		result.Members, result.Skipped = []models.Written{}, []models.NamedRef{}
		existing, err := st.Members.FindMemberships(ctx, projectID, refs)
		if err != nil {
			return err
		}
		var toCreate []models.Ref
		for _, a := range named {
			if _, ok := existing[a.Key()]; ok {
				result.Skipped = append(result.Skipped, a)
			} else {
				toCreate = append(toCreate, a.Ref)
			}
		}
		if len(toCreate) == 0 {
			return nil
		}
		users, identities := models.IDsOf(toCreate, models.TypeUser), models.IDsOf(toCreate, models.TypeMachineIdentity)
		activeUsers, activeIdentities, err := st.Members.LockOrgAccess(ctx, orgID, users, identities)
		if err != nil {
			return err
		}
		var lost []string
		for _, id := range users {
			if !activeUsers[id] {
				lost = append(lost, id)
			}
		}
		for _, id := range identities {
			if !activeIdentities[id] {
				lost = append(lost, id)
			}
		}
		if len(lost) > 0 {
			verb := "are"
			if len(lost) == 1 {
				verb = "is"
			}
			return errutil.BadRequest("%s %s no longer an active member of this organization, so access was not granted.", models.Quoted(lost), verb)
		}
		created, err := st.Members.CreateMemberships(ctx, orgID, projectID, toCreate, role)
		if err != nil {
			return err
		}
		if err := st.Members.DeleteAccessRequests(ctx, projectID, users); err != nil {
			return err
		}
		for _, a := range toCreate {
			result.Members = append(result.Members, models.Written{Ref: a, Role: role, AddedAt: created[a.Key()], Name: nameOf(names, a)})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

// ChangeRole sets the role of members named by id. Non-members and members already in the role are skipped.
func (s *Service) ChangeRole(ctx context.Context, actor *auth.Identity, projectID, role string, ids IDs) (*ChangeResult[models.Written], error) {
	ids.Emails = nil
	permission, err := s.checkCanChange(ctx, actor, projectID, changeEdit, ids.types())
	if err != nil {
		return nil, err
	}
	if err := validRole(role); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	named, err := s.resolveNamed(ctx, orgID, ids)
	if err != nil {
		return nil, err
	}
	refs := models.RefsOf(named)
	if slices.ContainsFunc(refs, func(r models.Ref) bool { return isSelf(r, actor) }) {
		return nil, errutil.Forbidden("You cannot change your own role")
	}
	current, err := s.currentRoles(ctx, projectID, refs)
	if err != nil {
		return nil, err
	}
	if err := s.assertRoleBoundary(ctx, actor, permission, current, "Failed to change the role of a more privileged member"); err != nil {
		return nil, err
	}
	if err := s.assertRoleBoundary(ctx, actor, permission, withRole(refs, role), "Failed to give the member this role"); err != nil {
		return nil, err
	}
	// Promotion only: taking admin away from a deactivated member has to work without reactivating them first.
	if role == models.RoleAdmin {
		if err := s.assertAddable(ctx, named, orgID, projectID); err != nil {
			return nil, err
		}
	}
	names, err := s.names(ctx, refs)
	if err != nil {
		return nil, err
	}
	result := &ChangeResult[models.Written]{}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		result.Members, result.Skipped = []models.Written{}, []models.NamedRef{}
		// Before the roles are read: two changes for one member that both read the old role would each insert theirs.
		if err := st.Members.LockAdmins(ctx, projectID); err != nil {
			return err
		}
		existing, err := st.Members.FindMemberships(ctx, projectID, refs)
		if err != nil {
			return err
		}
		var toChange []models.Membership
		for _, a := range named {
			m, ok := existing[a.Key()]
			if !ok || m.HoldsOnly(role) {
				result.Skipped = append(result.Skipped, a)
				continue
			}
			toChange = append(toChange, m)
		}
		if len(toChange) == 0 {
			return nil
		}
		membershipIDs := make([]string, len(toChange))
		changed := make([]models.Ref, len(toChange))
		for i, m := range toChange {
			membershipIDs[i], changed[i] = m.ID, m.Actor
		}
		if role != models.RoleAdmin {
			if err := assertRetainsAdmin(ctx, st.Members, projectID, membershipIDs); err != nil {
				return err
			}
		}
		if err := st.Members.ReplaceRoles(ctx, membershipIDs, role); err != nil {
			return err
		}
		// A demoted admin no longer reaches the bundles they hold no grant on, so what they saved there goes.
		if !slices.Contains(avmodels.RolesReachingEveryBundle, role) {
			if err := st.Members.ClearPersonalValues(ctx, projectID, changed, nil); err != nil {
				return err
			}
		}
		for _, m := range toChange {
			result.Members = append(result.Members, models.Written{Ref: m.Actor, Role: role, AddedAt: m.CreatedAt, Name: nameOf(names, m.Actor)})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

// Remove takes members named by id out of the project, with every grant they hold in it. Non-members are skipped.
func (s *Service) Remove(ctx context.Context, actor *auth.Identity, projectID string, ids IDs) (*ChangeResult[models.Removed], error) {
	ids.Emails = nil
	permission, err := s.checkCanChange(ctx, actor, projectID, changeRemove, ids.types())
	if err != nil {
		return nil, err
	}
	named, err := s.resolveNamed(ctx, actor.OrgID.String(), ids)
	if err != nil {
		return nil, err
	}
	refs := models.RefsOf(named)
	// Naming yourself is a mistake, not a no-op: skipping it would let an admin believe they had left.
	if slices.ContainsFunc(refs, func(r models.Ref) bool { return isSelf(r, actor) }) {
		return nil, errutil.Forbidden("You cannot remove your own access")
	}
	current, err := s.currentRoles(ctx, projectID, refs)
	if err != nil {
		return nil, err
	}
	if err := s.assertRoleBoundary(ctx, actor, permission, current, "Failed to remove a more privileged member"); err != nil {
		return nil, err
	}
	// An identity scoped to this project exists only to be a member here; detached, no screen could reach it.
	if identities := models.IDsOf(refs, models.TypeMachineIdentity); len(identities) > 0 {
		projects, err := s.deps.Members.IdentityProjects(ctx, identities)
		if err != nil {
			return nil, err
		}
		var owned []string
		for _, id := range identities {
			if projects[id] == projectID {
				owned = append(owned, id)
			}
		}
		if len(owned) > 0 {
			return nil, errutil.BadRequest("Machine identity(s) %s are managed by Agent Vault. Delete the identity instead of removing its access", models.Quoted(owned))
		}
	}
	names, err := s.names(ctx, refs)
	if err != nil {
		return nil, err
	}
	result := &ChangeResult[models.Removed]{}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		result.Members, result.Skipped = []models.Removed{}, []models.NamedRef{}
		existing, err := st.Members.FindMemberships(ctx, projectID, refs)
		if err != nil {
			return err
		}
		var held []models.Ref
		var membershipIDs []string
		for _, a := range named {
			m, ok := existing[a.Key()]
			if !ok {
				result.Skipped = append(result.Skipped, a)
				continue
			}
			held, membershipIDs = append(held, a.Ref), append(membershipIDs, m.ID)
		}
		if len(held) == 0 {
			return nil
		}
		if err := assertRetainsAdmin(ctx, st.Members, projectID, membershipIDs); err != nil {
			return err
		}
		if err := st.Members.LockMemberships(ctx, membershipIDs); err != nil {
			return err
		}
		if err := st.Members.DeleteGrants(ctx, projectID, held); err != nil {
			return err
		}
		// Roles and delegation rows cascade on the membership.
		if err := st.Members.DeleteMemberships(ctx, membershipIDs); err != nil {
			return err
		}
		if err := st.Members.ClearPersonalValues(ctx, projectID, held, nil); err != nil {
			return err
		}
		for _, a := range held {
			result.Members = append(result.Members, models.Removed{Ref: a, Name: nameOf(names, a)})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}
