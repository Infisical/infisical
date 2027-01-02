package models

import (
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

var (
	testOrgID    = uuid.MustParse("11111111-1111-4111-8111-111111111111")
	testUserID   = uuid.MustParse("22222222-2222-4222-8222-222222222222")
	testGroupID  = uuid.MustParse("44444444-4444-4444-8444-444444444444")
	testCustomID = uuid.MustParse("55555555-5555-4555-8555-555555555555")
	testNow      = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
)

func permanent(role string) RoleInput { return RoleInput{Role: role} }

func temporary(role string) RoleInput {
	start := testNow
	return RoleInput{Role: role, IsTemporary: true, TemporaryRange: "1h", TemporaryAccessStartTime: &start}
}

func projectMembershipInput() NewMembershipInput {
	return NewMembershipInput{
		Scope: ProjectScope(testOrgID, "project-1"),
		Actor: Actor{Kind: ActorUser, ID: testUserID},
		Roles: []RoleInput{permanent("member")},
	}
}

func mustMembership(t *testing.T, in NewMembershipInput) *Membership {
	t.Helper()
	membership, err := NewMembership(in, testNow)
	if err != nil {
		t.Fatalf("NewMembership: %v", err)
	}
	return membership
}

func assertRefused(t *testing.T, err error, message string) {
	t.Helper()
	if err == nil || !strings.Contains(err.Error(), message) {
		t.Fatalf("error = %v, want %q", err, message)
	}
}

func storedRoles(m *Membership) []string {
	slugs := []string{}
	for _, role := range m.Roles() {
		slugs = append(slugs, role.Record().Role)
	}
	return slugs
}

func TestNewMembership_RefusesOnlyTemporaryRoles(t *testing.T) {
	cases := []struct {
		kind    ActorKind
		message string
	}{
		{ActorUser, "User must have at least one permanent role"},
		{ActorIdentity, "Identity must have at least one permanent role"},
		{ActorGroup, "Group must have at least one permanent role"},
	}
	for _, tc := range cases {
		in := projectMembershipInput()
		in.Actor = Actor{Kind: tc.kind, ID: uuid.New()}
		in.Roles = []RoleInput{temporary("member")}
		_, err := NewMembership(in, testNow)
		assertRefused(t, err, tc.message)
	}
}

func TestNewMembership_RefusesATemporaryRoleWithoutAStartTime(t *testing.T) {
	in := projectMembershipInput()
	in.Roles = []RoleInput{permanent("member"), {Role: "admin", IsTemporary: true, TemporaryRange: "1h"}}
	_, err := NewMembership(in, testNow)
	assertRefused(t, err, "Temporary role must have access start time and range")
}

func TestNewMembership_EndsATemporaryRoleItsRangeAfterItsStart(t *testing.T) {
	in := projectMembershipInput()
	start := testNow
	in.Roles = []RoleInput{permanent("member"), {Role: "admin", IsTemporary: true, TemporaryRange: "2h", TemporaryAccessStartTime: &start}}

	record := mustMembership(t, in).Roles()[1].Record()

	if !record.TemporaryAccessEndTime.Equal(start.Add(2 * time.Hour)) {
		t.Errorf("end = %v", record.TemporaryAccessEndTime)
	}
	if record.TemporaryMode != "relative" {
		t.Errorf("mode = %q", record.TemporaryMode)
	}
}

func TestNewMembership_StoresACustomRoleAsCustomWithItsID(t *testing.T) {
	in := projectMembershipInput()
	in.Roles = []RoleInput{permanent("auditor")}
	in.CustomRoleIDs = CustomRoleIDs{"auditor": testCustomID}

	role := mustMembership(t, in).Roles()[0]

	if role.Record().Role != CustomSlug || *role.Record().CustomRoleID != testCustomID || role.EffectiveSlug() != "auditor" {
		t.Errorf("role = %+v", role.Record())
	}
}

func TestNewMembership_RefusesAnInviteStatusOutsideAnOrganization(t *testing.T) {
	in := projectMembershipInput()
	in.Status = OrgMembershipInvited
	_, err := NewMembership(in, testNow)
	assertRefused(t, err, "Only an organization membership can be invited or accepted")
}

func TestChangeRoles_RefusesAllTemporaryRolesAndKeepsTheOldOnes(t *testing.T) {
	membership := mustMembership(t, projectMembershipInput())

	err := membership.ChangeRoles([]RoleInput{temporary("admin")}, nil, testNow)

	assertRefused(t, err, "User must have at least one permanent role")
	if got := storedRoles(membership); !reflect.DeepEqual(got, []string{"member"}) {
		t.Errorf("roles = %v", got)
	}
	if membership.HasRoleChanges() {
		t.Error("a refused change must not mark the roles changed")
	}
}

func TestHoldsPermanently(t *testing.T) {
	temporaryAdmin := projectMembershipInput()
	temporaryAdmin.Roles = []RoleInput{permanent("member"), temporary("admin")}
	if mustMembership(t, temporaryAdmin).HoldsPermanently("admin") {
		t.Error("a temporary role is not held permanently")
	}

	customAdmin := projectMembershipInput()
	customAdmin.Roles = []RoleInput{permanent("admin")}
	customAdmin.CustomRoleIDs = CustomRoleIDs{"admin": testCustomID}
	if mustMembership(t, customAdmin).HoldsPermanently("admin") {
		t.Error("a custom role with the built-in slug does not count")
	}

	admin := projectMembershipInput()
	admin.Roles = []RoleInput{permanent("admin")}
	membership := mustMembership(t, admin)
	if !membership.HoldsPermanently("admin") {
		t.Error("a permanent built-in role is held")
	}
	membership.Deactivate()
	if membership.HoldsPermanently("admin") {
		t.Error("an inactive membership holds nothing")
	}
}

func TestAssignsRole(t *testing.T) {
	in := projectMembershipInput()
	in.Roles = []RoleInput{permanent("member"), temporary("admin")}
	membership := mustMembership(t, in)

	if !membership.AssignsRole("admin") {
		t.Error("a temporary assignment counts")
	}
	if membership.AssignsRole("viewer") {
		t.Error("a slug that was not assigned does not count")
	}
}

func TestAccept_RefusesAProjectMembership(t *testing.T) {
	membership := mustMembership(t, projectMembershipInput())
	assertRefused(t, membership.Accept(), "Only an organization membership can be accepted")
	if membership.Status() != "" {
		t.Errorf("status = %q", membership.Status())
	}
}

func TestActiveOrgIDs_OwnRowDecidesAndAGroupRowOnlyWhereThereIsNone(t *testing.T) {
	user := Actor{Kind: ActorUser, ID: testUserID}
	group := Actor{Kind: ActorGroup, ID: testGroupID}
	orgActive, orgDeactivated, orgViaGroup, orgIdleGroup := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	inOrg := func(orgID uuid.UUID, actor Actor, isActive bool) *Membership {
		membership := mustMembership(t, NewMembershipInput{Scope: OrgScope(orgID), Actor: actor, Roles: []RoleInput{permanent("member")}})
		if !isActive {
			membership.Deactivate()
		}
		return membership
	}

	active := ActiveOrgIDs([]*Membership{
		inOrg(orgActive, user, true),
		inOrg(orgDeactivated, user, false),
		inOrg(orgDeactivated, group, true),
		inOrg(orgViaGroup, group, true),
		inOrg(orgIdleGroup, group, false),
	}, user)

	if want := map[uuid.UUID]bool{orgActive: true, orgViaGroup: true}; !reflect.DeepEqual(active, want) {
		t.Errorf("active = %v, want %v", active, want)
	}
}

func TestBoundedSlugsOf(t *testing.T) {
	past, future, epoch := testNow.Add(-time.Minute), testNow.Add(time.Minute), time.Unix(0, 0)
	custom := func(slug string) RoleAssignmentRecord {
		id := testCustomID
		return RoleAssignmentRecord{Role: CustomSlug, CustomRoleID: &id, CustomRoleSlug: slug}
	}
	temporaryUntil := func(record RoleAssignmentRecord, end time.Time) RoleAssignmentRecord {
		record.IsTemporary = true
		record.TemporaryAccessEndTime = &end
		return record
	}
	cases := []struct {
		name  string
		roles []RoleAssignmentRecord
		want  []string
	}{
		{"prefers the custom role slug", []RoleAssignmentRecord{custom("release-manager")}, []string{"release-manager"}},
		{"falls back to the role column", []RoleAssignmentRecord{{Role: "admin"}, {Role: "member"}}, []string{"admin", "member"}},
		{"drops no-access", []RoleAssignmentRecord{{Role: "no-access"}, {Role: "admin"}}, []string{"admin"}},
		{"drops expired temporary roles", []RoleAssignmentRecord{
			temporaryUntil(RoleAssignmentRecord{Role: "admin"}, past), temporaryUntil(RoleAssignmentRecord{Role: "member"}, future),
		}, []string{"member"}},
		{"keeps permanent roles whatever their end time", []RoleAssignmentRecord{{Role: "admin", TemporaryAccessEndTime: &epoch}}, []string{"admin"}},
		{"deduplicates a slug held permanently and temporarily", []RoleAssignmentRecord{
			custom("release-manager"), temporaryUntil(custom("release-manager"), future),
		}, []string{"release-manager"}},
		{"deduplicates slugs across memberships", []RoleAssignmentRecord{
			{Role: "member"}, {Role: "member"}, custom("auditor"), custom("auditor"),
		}, []string{"member", "auditor"}},
		{"empty when every role filters out", []RoleAssignmentRecord{
			{Role: "no-access"}, temporaryUntil(RoleAssignmentRecord{Role: "admin"}, past),
		}, []string{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			roles := make([]RoleAssignment, len(tc.roles))
			for i, record := range tc.roles {
				roles[i] = RestoreRoleAssignment(record)
			}
			if got := BoundedSlugsOf(roles, testNow); !reflect.DeepEqual(got, tc.want) {
				t.Errorf("slugs = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestHasRoleChanges_SetByChangeRolesNotByStatusChanges(t *testing.T) {
	membership := mustMembership(t, projectMembershipInput())
	membership.Deactivate()
	if membership.HasRoleChanges() {
		t.Fatal("deactivating is not a role change")
	}
	if err := membership.ChangeRoles([]RoleInput{permanent("viewer")}, nil, testNow); err != nil {
		t.Fatal(err)
	}
	if !membership.HasRoleChanges() {
		t.Error("ChangeRoles must mark the roles changed")
	}
}

func TestAssertPlanAllowsRoles(t *testing.T) {
	builtIn := []string{"admin", "member"}
	roles := []RoleInput{permanent("member"), permanent("auditor")}

	if err := AssertPlanAllowsRoles(ActorIdentity, roles, builtIn, true); err != nil {
		t.Errorf("a plan with RBAC allows custom roles: %v", err)
	}
	if err := AssertPlanAllowsRoles(ActorGroup, roles[:1], builtIn, false); err != nil {
		t.Errorf("built-in roles need no plan: %v", err)
	}
	assertRefused(t, AssertPlanAllowsRoles(ActorIdentity, roles, builtIn, false), "Failed to assign custom role to identity due to plan RBAC restriction")
	assertRefused(t, AssertPlanAllowsRoles(ActorGroup, roles, builtIn, false), "Failed to assign custom role to group due to plan RBAC restriction")
	assertRefused(t, AssertPlanAllowsRoles(ActorUser, roles, builtIn, false), "Failed to set custom default role due to plan RBAC restriction")
}

func TestNewGroupMember_OnlyAUserCanBePending(t *testing.T) {
	_, err := NewGroupMember(testGroupID, Actor{Kind: ActorIdentity, ID: uuid.New()}, true)
	assertRefused(t, err, "Only a user can be a pending group member")

	member, err := NewGroupMember(testGroupID, Actor{Kind: ActorUser, ID: testUserID}, true)
	if err != nil || !member.IsPending {
		t.Errorf("member = %+v, err = %v", member, err)
	}
}

func TestProjectMemberGrants_GrantsFor(t *testing.T) {
	user := Actor{Kind: ActorUser, ID: testUserID}
	direct := mustMembership(t, projectMembershipInput())
	viaGroup := projectMembershipInput()
	viaGroup.Actor = Actor{Kind: ActorGroup, ID: testGroupID}
	viaGroup.Roles = []RoleInput{permanent("viewer")}
	other := projectMembershipInput()
	other.Actor = Actor{Kind: ActorUser, ID: uuid.New()}
	grants := RestoreProjectMemberGrants(
		[]*Membership{direct, mustMembership(t, viaGroup), mustMembership(t, other)}, nil,
		[]OwnedAttribute{{Attribute: Attribute{Key: "team", Value: "blue"}, Owner: user}},
	)

	if got := len(grants.DirectMembers()); got != 2 {
		t.Errorf("direct members = %d, want 2", got)
	}
	if got := len(grants.GroupMembers()); got != 1 {
		t.Errorf("group members = %d, want 1", got)
	}
	all := grants.GrantsFor(user, []uuid.UUID{testGroupID}, true)
	if got := len(all.Memberships()); got != 2 {
		t.Errorf("memberships with direct = %d, want 2", got)
	}
	groupOnly := grants.GrantsFor(user, []uuid.UUID{testGroupID}, false)
	if got := groupOnly.Memberships(); len(got) != 1 || !got[0].ViaGroup() {
		t.Errorf("memberships without direct = %+v", got)
	}
	if got := all.AttributeMap()["team"]; got != "blue" {
		t.Errorf("team attribute = %q", got)
	}
}
