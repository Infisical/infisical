package grouptest

import (
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/domain/platform/group/store"
)

// Fixtures seeds the rows the group listings read. Every user and identity is an organization
// member of the org it is created in; a new group is linked to its owning org. Names must be
// lower-case and unique within a test so both stores order them the same way.
type Fixtures interface {
	NewOrg() uuid.UUID
	NewGroup(orgID uuid.UUID, name string) uuid.UUID
	LinkGroupToOrg(groupID, orgID uuid.UUID)
	NewUser(orgID uuid.UUID, firstName string) uuid.UUID
	NewIdentity(orgID uuid.UUID, name string) uuid.UUID
	NewProject(orgID uuid.UUID, name string) string
	AddUserToGroup(groupID, userID uuid.UUID)
	AddIdentityToGroup(groupID, identityID uuid.UUID)
	AddGroupToProject(groupID uuid.UUID, projectID string)
	// GrantProjectRole gives the group's membership in the project a built-in role.
	GrantProjectRole(groupID uuid.UUID, projectID, role string)
	// GrantCustomProjectRole creates a custom role with that slug in the project and grants it.
	GrantCustomProjectRole(groupID uuid.UUID, projectID, slug string)
}

func equal[T comparable](t *testing.T, what string, got, want []T) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Fatalf("%s: got %v, want %v", what, got, want)
	}
}

// RunStoreContract is what every store.Store must do.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := t.Context()

	t.Run("writes project groups and replaces their membership roles", func(t *testing.T) {
		orgID := fx.NewOrg()
		groupID := fx.NewGroup(orgID, "write-contract")
		projectID := fx.NewProject(orgID, "write-contract")
		scope, err := s.FindProjectScope(ctx, projectID)
		require.NoError(t, err)
		require.Equal(t, orgID, scope.OrgID)
		groups, err := s.FindGroupNamesakes(ctx, orgID, "write-contract")
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{groupID}, groups)
		group, err := s.FindGroupDetails(ctx, groupID)
		require.NoError(t, err)
		require.Equal(t, groupID, group.ID)
		count, err := s.CountProjectGroups(ctx, projectID)
		require.NoError(t, err)
		require.Zero(t, count)
		now := time.Now().UTC().Truncate(time.Second)
		member, err := access.NewMembership(access.NewMembershipInput{
			Scope: scope.Scope(), Actor: access.Actor{Kind: access.ActorGroup, ID: groupID},
			Roles: []access.RoleInput{{Role: "member"}},
		}, now)
		require.NoError(t, err)
		require.NoError(t, s.InsertGroupProjectMember(ctx, member))
		found, err := s.FindGroupProjectMember(ctx, scope.Scope(), groupID)
		require.NoError(t, err)
		require.Equal(t, member.ID(), found.ID())
		count, err = s.CountProjectGroups(ctx, projectID)
		require.NoError(t, err)
		require.Equal(t, 1, count)
		require.NoError(t, found.ChangeRoles([]access.RoleInput{
			{Role: "viewer"}, {Role: "admin", IsTemporary: true, TemporaryRange: "1h", TemporaryAccessStartTime: &now},
		}, nil, now))
		updated, err := s.UpdateGroupProjectMember(ctx, found)
		require.NoError(t, err)
		require.ElementsMatch(t, []string{"viewer", "admin"}, updated.BoundedRoleSlugs(now))
		admins, err := s.CountOtherProjectAdmins(ctx, scope.Scope(), uuid.Nil, now)
		require.NoError(t, err)
		require.Equal(t, 1, admins)
		deleted, err := s.RemoveGroupProjectMember(ctx, updated)
		require.NoError(t, err)
		require.True(t, deleted)
		found, err = s.FindGroupProjectMember(ctx, scope.Scope(), groupID)
		require.NoError(t, err)
		require.Nil(t, found)
	})

	t.Run("deleting an org link leaves the owner and snapshots access", func(t *testing.T) {
		root, sub := fx.NewOrg(), fx.NewOrg()
		groupID := fx.NewGroup(root, "unlink-contract")
		identity := fx.NewIdentity(root, "unlink-contract")
		fx.AddIdentityToGroup(groupID, identity)
		fx.LinkGroupToOrg(groupID, sub)
		links, err := s.ListOrgLinks(ctx, groupID, root)
		if err != nil || len(links) != 1 {
			t.Fatalf("linked organizations: %v, %v", links, err)
		}
		members, err := s.ListGroupActors(ctx, groupID)
		if err != nil {
			t.Fatal(err)
		}
		equal(t, "group actors", members, []models.GroupActor{{ID: identity, Identity: true}})
		lost, err := s.FilterIdentitiesWithoutOrgAccess(ctx, sub, []uuid.UUID{identity})
		if err != nil || len(lost) != 0 {
			t.Fatalf("access before unlink: %v, %v", lost, err)
		}
		if err := s.DeleteOrgGroupMemberships(ctx, groupID, sub); err != nil {
			t.Fatal(err)
		}
		lost, err = s.FilterIdentitiesWithoutOrgAccess(ctx, sub, []uuid.UUID{identity})
		if err != nil {
			t.Fatal(err)
		}
		equal(t, "identities losing access", lost, []uuid.UUID{identity})
		if deleted, err := s.DeleteOwnedGroup(ctx, groupID, sub); err != nil || deleted {
			t.Fatalf("delete in linked org: %t, %v", deleted, err)
		}
		if deleted, err := s.DeleteOwnedGroup(ctx, groupID, root); err != nil || !deleted {
			t.Fatalf("delete in owner org: %t, %v", deleted, err)
		}
		members, err = s.ListGroupActors(ctx, groupID)
		if err != nil || len(members) != 0 {
			t.Fatalf("group actors after delete: %v, %v", members, err)
		}
	})

	t.Run("identity write lookups use direct membership and linked orgs", func(t *testing.T) {
		root, sub, other := fx.NewOrg(), fx.NewOrg(), fx.NewOrg()
		groupID := fx.NewGroup(root, "builders")
		identityID := fx.NewIdentity(root, "builder")
		for _, tc := range []struct {
			orgID uuid.UUID
			want  bool
		}{{root, true}, {other, false}} {
			if got, err := s.HasDirectOrgIdentity(ctx, tc.orgID, identityID); err != nil || got != tc.want {
				t.Fatalf("HasDirectOrgIdentity(%s) = %v, %v, want %v", tc.orgID, got, err, tc.want)
			}
		}
		if changed, err := s.ChangesIdentityOrgAccess(ctx, groupID, identityID); err != nil || changed {
			t.Fatalf("ChangesIdentityOrgAccess before link = %v, %v", changed, err)
		}
		fx.LinkGroupToOrg(groupID, sub)
		if changed, err := s.ChangesIdentityOrgAccess(ctx, groupID, identityID); err != nil || !changed {
			t.Fatalf("ChangesIdentityOrgAccess after link = %v, %v", changed, err)
		}
		group, roles, err := s.FindOrgGroupWithRoles(ctx, sub, groupID)
		if err != nil || group == nil || group.ID != groupID || group.OwnerOrgID != root {
			t.Fatalf("FindOrgGroupWithRoles(linked) = %v, %v", group, err)
		}
		equal(t, "role slugs", roles, []string{"member"})
		if group, roles, err := s.FindOrgGroupWithRoles(ctx, other, groupID); err != nil || group != nil || len(roles) != 0 {
			t.Fatalf("FindOrgGroupWithRoles(other) = %v, %v, %v", group, roles, err)
		}
	})

	t.Run("FindInOrg sees own and linked groups only", func(t *testing.T) {
		root, sub, other := fx.NewOrg(), fx.NewOrg(), fx.NewOrg()
		groupID := fx.NewGroup(root, "engineers")
		fx.LinkGroupToOrg(groupID, sub)

		for _, orgID := range []uuid.UUID{root, sub} {
			group, err := s.FindInOrg(ctx, orgID, groupID)
			if err != nil || group == nil {
				t.Fatalf("FindInOrg(%s) = %v, %v", orgID, group, err)
			}
			if group.ID != groupID || group.Name != "engineers" || group.OwnerOrgID != root {
				t.Fatalf("unexpected group %+v", group)
			}
		}
		if group, err := s.FindInOrg(ctx, other, groupID); err != nil || group != nil {
			t.Fatalf("FindInOrg(other) = %v, %v, want nil, nil", group, err)
		}
		if group, err := s.FindInOrg(ctx, root, uuid.New()); err != nil || group != nil {
			t.Fatalf("FindInOrg(missing) = %v, %v, want nil, nil", group, err)
		}
	})

	t.Run("ListAvailableGroups lists root groups the sub-organization has not linked", func(t *testing.T) {
		root, sub := fx.NewOrg(), fx.NewOrg()
		linked, unlinked := fx.NewGroup(root, "linked"), fx.NewGroup(root, "unlinked")
		fx.NewGroup(sub, "own")
		fx.LinkGroupToOrg(linked, sub)

		groups, err := s.ListAvailableGroups(ctx, sub, root)
		if err != nil {
			t.Fatal(err)
		}
		if len(groups) != 1 || groups[0].ID != unlinked || groups[0].Name != "unlinked" {
			t.Fatalf("got %+v, want only the unlinked group", groups)
		}
		groups, err = s.ListAvailableGroups(ctx, root, root)
		if err != nil || groups == nil || len(groups) != 0 {
			t.Fatalf("root org: got %v, %v, want empty non-nil", groups, err)
		}
	})

	t.Run("ListPossibleUsers filters, searches and pages", func(t *testing.T) {
		org := fx.NewOrg()
		groupID := fx.NewGroup(org, "g")
		alice, bob, carol := fx.NewUser(org, "alice"), fx.NewUser(org, "bob"), fx.NewUser(org, "carol")
		fx.NewUser(fx.NewOrg(), "outsider")
		fx.AddUserToGroup(groupID, alice)
		fx.AddUserToGroup(groupID, carol)

		ids := func(q *store.UsersQuery) ([]uuid.UUID, int) {
			t.Helper()
			q.OrgID, q.GroupID = org, groupID
			users, total, err := s.ListPossibleUsers(ctx, q)
			if err != nil {
				t.Fatal(err)
			}
			out := make([]uuid.UUID, len(users))
			for i, u := range users {
				out[i] = u.ID
				if u.IsPartOfGroup != (u.JoinedGroupAt != nil) {
					t.Fatalf("user %s: IsPartOfGroup=%v but JoinedGroupAt=%v", u.Username, u.IsPartOfGroup, u.JoinedGroupAt)
				}
			}
			return out, total
		}

		got, total := ids(&store.UsersQuery{})
		equal(t, "all", got, []uuid.UUID{alice, bob, carol})
		if total != 3 {
			t.Fatalf("total = %d, want 3", total)
		}
		got, _ = ids(&store.UsersQuery{Filter: models.UserFilterExistingMembers})
		equal(t, "members", got, []uuid.UUID{alice, carol})
		got, _ = ids(&store.UsersQuery{Filter: models.UserFilterNonMembers})
		equal(t, "non-members", got, []uuid.UUID{bob})
		got, total = ids(&store.UsersQuery{Search: "ali"})
		equal(t, "search", got, []uuid.UUID{alice})
		if total != 1 {
			t.Fatalf("search total = %d, want 1", total)
		}
		got, _ = ids(&store.UsersQuery{Username: "bob@"})
		equal(t, "username", got, []uuid.UUID{bob})
		got, total = ids(&store.UsersQuery{Offset: 1, Limit: 1})
		equal(t, "page", got, []uuid.UUID{bob})
		if total != 3 {
			t.Fatalf("paged total = %d, want 3", total)
		}
	})

	t.Run("ListPossibleMachineIdentities filters and searches", func(t *testing.T) {
		org := fx.NewOrg()
		groupID := fx.NewGroup(org, "g")
		api, worker := fx.NewIdentity(org, "api"), fx.NewIdentity(org, "worker")
		fx.AddIdentityToGroup(groupID, worker)

		ids := func(q *store.MachineIdentitiesQuery) []uuid.UUID {
			t.Helper()
			q.OrgID, q.GroupID = org, groupID
			identities, total, err := s.ListPossibleMachineIdentities(ctx, q)
			if err != nil {
				t.Fatal(err)
			}
			if total != len(identities) {
				t.Fatalf("total = %d, want %d", total, len(identities))
			}
			out := make([]uuid.UUID, len(identities))
			for i, identity := range identities {
				out[i] = identity.ID
			}
			return out
		}
		equal(t, "all", ids(&store.MachineIdentitiesQuery{}), []uuid.UUID{api, worker})
		equal(t, "assigned", ids(&store.MachineIdentitiesQuery{Filter: models.MachineIdentityFilterAssigned}), []uuid.UUID{worker})
		equal(t, "unassigned", ids(&store.MachineIdentitiesQuery{Filter: models.MachineIdentityFilterNonAssigned}), []uuid.UUID{api})
		equal(t, "search", ids(&store.MachineIdentitiesQuery{Search: "work"}), []uuid.UUID{worker})
	})

	t.Run("ListMembers mixes users and identities ordered by name", func(t *testing.T) {
		org := fx.NewOrg()
		groupID := fx.NewGroup(org, "g")
		alice, zed := fx.NewUser(org, "alice"), fx.NewUser(org, "zed")
		fx.NewUser(org, "notmember")
		bot := fx.NewIdentity(org, "bot")
		fx.AddUserToGroup(groupID, alice)
		fx.AddUserToGroup(groupID, zed)
		fx.AddIdentityToGroup(groupID, bot)

		ids := func(q *store.MembersQuery) ([]string, int) {
			t.Helper()
			q.OrgID, q.GroupID = org, groupID
			members, total, err := s.ListMembers(ctx, q)
			if err != nil {
				t.Fatal(err)
			}
			out := make([]string, len(members))
			for i, m := range members {
				out[i] = m.ID
				if m.JoinedGroupAt == nil {
					t.Fatalf("member %s has no JoinedGroupAt", m.ID)
				}
				if (m.Type == models.MemberTypeUser) != (m.Username != "") || (m.Type == models.MemberTypeMachineIdentity) != (m.IdentityName != "") {
					t.Fatalf("member fields do not match type: %+v", m)
				}
			}
			return out, total
		}

		got, total := ids(&store.MembersQuery{})
		equal(t, "asc", got, []string{alice.String(), bot.String(), zed.String()})
		if total != 3 {
			t.Fatalf("total = %d, want 3", total)
		}
		got, _ = ids(&store.MembersQuery{Descending: true})
		equal(t, "desc", got, []string{zed.String(), bot.String(), alice.String()})
		got, _ = ids(&store.MembersQuery{MemberTypes: []models.MemberType{models.MemberTypeUser}})
		equal(t, "users", got, []string{alice.String(), zed.String()})
		got, _ = ids(&store.MembersQuery{MemberTypes: []models.MemberType{models.MemberTypeMachineIdentity}})
		equal(t, "identities", got, []string{bot.String()})
		got, _ = ids(&store.MembersQuery{Search: "bo"})
		equal(t, "search", got, []string{bot.String()})
		got, total = ids(&store.MembersQuery{Offset: 2, Limit: 5})
		equal(t, "page", got, []string{zed.String()})
		if total != 3 {
			t.Fatalf("paged total = %d, want 3", total)
		}
	})

	t.Run("ListProjects marks the projects the group is assigned to", func(t *testing.T) {
		org := fx.NewOrg()
		groupID := fx.NewGroup(org, "g")
		alpha, beta := fx.NewProject(org, "alpha"), fx.NewProject(org, "beta")
		fx.NewProject(fx.NewOrg(), "elsewhere")
		fx.AddGroupToProject(groupID, beta)

		ids := func(q *store.ProjectsQuery) []string {
			t.Helper()
			q.OrgID, q.GroupID = org, groupID
			projects, total, err := s.ListProjects(ctx, q)
			if err != nil {
				t.Fatal(err)
			}
			if total != len(projects) {
				t.Fatalf("total = %d, want %d", total, len(projects))
			}
			out := make([]string, len(projects))
			for i, p := range projects {
				out[i] = p.ID
				if (p.ID == beta) != (p.JoinedGroupAt != nil) {
					t.Fatalf("project %s: JoinedGroupAt = %v", p.Name, p.JoinedGroupAt)
				}
			}
			return out
		}
		equal(t, "all", ids(&store.ProjectsQuery{}), []string{alpha, beta})
		equal(t, "desc", ids(&store.ProjectsQuery{Descending: true}), []string{beta, alpha})
		equal(t, "assigned", ids(&store.ProjectsQuery{Filter: models.ProjectFilterAssigned}), []string{beta})
		equal(t, "unassigned", ids(&store.ProjectsQuery{Filter: models.ProjectFilterUnassigned}), []string{alpha})
		equal(t, "search", ids(&store.ProjectsQuery{Search: "alp"}), []string{alpha})
	})

	t.Run("project memberships carry the group and its roles", func(t *testing.T) {
		ctx := t.Context()
		org := fx.NewOrg()
		zeta, alpha, roleless := fx.NewGroup(org, "zeta"), fx.NewGroup(org, "alpha"), fx.NewGroup(org, "roleless")
		projectID, other := fx.NewProject(org, "payments"), fx.NewProject(org, "other")
		for _, g := range []uuid.UUID{zeta, alpha, roleless} {
			fx.AddGroupToProject(g, projectID)
		}
		fx.AddGroupToProject(zeta, other)
		fx.GrantProjectRole(zeta, other, "admin")
		fx.GrantProjectRole(zeta, projectID, "member")
		fx.GrantProjectRole(alpha, projectID, "viewer")
		fx.GrantCustomProjectRole(alpha, projectID, "deployer")

		memberships, err := s.ListProjectMemberships(ctx, org, projectID)
		if err != nil {
			t.Fatal(err)
		}
		groupIDs := make([]uuid.UUID, 0, len(memberships))
		for i := range memberships {
			groupIDs = append(groupIDs, memberships[i].Group.ID)
		}
		equal(t, "ordered by group name, roleless skipped", groupIDs, []uuid.UUID{alpha, zeta})

		first := memberships[0]
		if first.ProjectID != projectID || first.Group.Name != "alpha" || first.Group.OwnerOrgID != org {
			t.Fatalf("unexpected membership %+v", first)
		}
		if len(first.Roles) != 2 || first.Roles[0].Role != "viewer" || first.Roles[0].CustomRoleSlug != nil {
			t.Fatalf("unexpected roles %+v", first.Roles)
		}
		custom := first.Roles[1]
		if custom.Role != "custom" || custom.CustomRoleSlug == nil || *custom.CustomRoleSlug != "deployer" || custom.CustomRoleName == nil {
			t.Fatalf("unexpected custom role %+v", custom)
		}

		found, err := s.FindProjectMembership(ctx, org, projectID, zeta)
		if err != nil {
			t.Fatal(err)
		}
		if found == nil || found.ID != memberships[1].ID || len(found.Roles) != 1 || found.Roles[0].Role != "member" {
			t.Fatalf("FindProjectMembership = %+v", found)
		}

		for what, lookup := range map[string]func() (*models.ProjectMembership, error){
			"roleless membership": func() (*models.ProjectMembership, error) {
				return s.FindProjectMembership(ctx, org, projectID, roleless)
			},
			"group not in project": func() (*models.ProjectMembership, error) { return s.FindProjectMembership(ctx, org, other, alpha) },
			"another organization": func() (*models.ProjectMembership, error) {
				return s.FindProjectMembership(ctx, fx.NewOrg(), projectID, zeta)
			},
		} {
			if got, err := lookup(); err != nil || got != nil {
				t.Fatalf("%s: got %+v, %v; want nil, nil", what, got, err)
			}
		}
		if foreign, err := s.ListProjectMemberships(ctx, fx.NewOrg(), projectID); err != nil || len(foreign) != 0 {
			t.Fatalf("another organization lists %v, %v", foreign, err)
		}
	})
}
