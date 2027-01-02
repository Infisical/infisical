package service

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	eventmodels "github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/models"
)

type fakeLicense struct{ groups bool }

func (f fakeLicense) GetPlan(context.Context, uuid.UUID) *licensemodels.Plan {
	plan, _ := licensemodels.RestorePlan(map[string]any{"groups": f.groups})
	return plan
}

// fakeGroupWriter keeps one org's groups; members are org membership ids and only known ones are kept.
type fakeGroupWriter struct {
	groups      map[uuid.UUID]*GroupWrite
	memberships map[string]bool
}

func (f *fakeGroupWriter) nameTaken(name string, except uuid.UUID) bool {
	for id, g := range f.groups {
		if id != except && g.Group.Name == name {
			return true
		}
	}
	return false
}

func (f *fakeGroupWriter) members(ids []string) []models.GroupMember {
	var out []models.GroupMember
	seen := map[string]bool{}
	for _, id := range ids {
		if f.memberships[id] && !seen[id] {
			seen[id] = true
			out = append(out, models.GroupMember{MembershipID: uuid.MustParse(id)})
		}
	}
	return out
}

func (f *fakeGroupWriter) CreateGroup(_ context.Context, _, _ uuid.UUID, state GroupState) (*GroupWrite, error) {
	if f.nameTaken(state.Name, uuid.Nil) {
		return nil, ErrGroupNameTaken
	}
	written := &GroupWrite{Group: models.Group{ID: uuid.New(), Name: state.Name, CreatedAt: time.Now()}, Members: f.members(state.MembershipIDs)}
	f.groups[written.Group.ID] = written
	return written, nil
}

func (f *fakeGroupWriter) UpdateGroup(_ context.Context, _, _, groupID uuid.UUID, decide func(models.Group, []models.GroupMember) (GroupState, error)) (*GroupWrite, error) {
	current, ok := f.groups[groupID]
	if !ok {
		return nil, nil
	}
	state, err := decide(current.Group, current.Members)
	if err != nil {
		return nil, err
	}
	if f.nameTaken(state.Name, groupID) {
		return nil, ErrGroupNameTaken
	}
	group := current.Group
	group.Name = state.Name
	updated := &GroupWrite{Group: group, Members: f.members(state.MembershipIDs)}
	f.groups[groupID] = updated
	return updated, nil
}

type groupFixture struct {
	*fixture
	writer            *fakeGroupWriter
	alice, bob, stray string
}

func newGroupFixture(t *testing.T, planHasGroups bool) *groupFixture {
	t.Helper()
	f := newFixture(t)
	g := &groupFixture{fixture: f, alice: uuid.NewString(), bob: uuid.NewString(), stray: uuid.NewString()}
	g.writer = &fakeGroupWriter{groups: map[uuid.UUID]*GroupWrite{}, memberships: map[string]bool{g.alice: true, g.bob: true}}
	orgs := fakeOrgs{f.orgID: {IsRoot: true, ScimEnabled: true, RootOrgID: f.orgID}, f.off: {IsRoot: true, RootOrgID: f.off}}
	f.svc = New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &Deps{
		Store: f.store, Organizations: orgs, Events: f.events, License: fakeLicense{groups: planHasGroups}, Groups: g.writer,
	})
	return g
}

func memberIDs(members []models.GroupMember) []string {
	var ids []string
	for _, m := range members {
		ids = append(ids, m.MembershipID.String())
	}
	return ids
}

func (g *groupFixture) seed(t *testing.T, name string, members ...string) uuid.UUID {
	t.Helper()
	written, err := g.writer.CreateGroup(t.Context(), g.orgID, g.orgID, GroupState{Name: name, MembershipIDs: members})
	if err != nil {
		t.Fatal(err)
	}
	return written.Group.ID
}

func (g *groupFixture) assertUnchanged(t *testing.T, before map[uuid.UUID]GroupWrite) {
	t.Helper()
	after := map[uuid.UUID]GroupWrite{}
	for id, w := range g.writer.groups {
		after[id] = *w
	}
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("groups changed: before %+v, after %+v", before, after)
	}
	if len(g.events.recorded) != 0 {
		t.Fatalf("recorded events %+v on a refused write", g.events.recorded)
	}
}

func (g *groupFixture) snapshot() map[uuid.UUID]GroupWrite {
	out := map[uuid.UUID]GroupWrite{}
	for id, w := range g.writer.groups {
		out[id] = *w
	}
	return out
}

func TestCreateGroupKeepsOnlyOrgMembers(t *testing.T) {
	g := newGroupFixture(t, true)
	written, err := g.svc.CreateGroup(t.Context(), g.orgID, "Eng", []string{g.alice, g.stray, "not-a-uuid"})
	if err != nil {
		t.Fatal(err)
	}
	if got := memberIDs(written.Members); !reflect.DeepEqual(got, []string{g.alice}) {
		t.Fatalf("members = %v", got)
	}
	want := []recordedEvent{{eventmodels.EventCreateGroup, map[string]any{"groupName": "Eng", "numberOfMembers": 1}}}
	if !reflect.DeepEqual(g.events.recorded, want) {
		t.Fatalf("events = %+v", g.events.recorded)
	}
}

func TestCreateGroupRefusals(t *testing.T) {
	cases := []struct {
		name          string
		planHasGroups bool
		useDisabled   bool
		displayName   string
		status        int
		detail        string
	}{
		{"plan without groups", false, false, "New", http.StatusBadRequest, createPlanRefusal},
		{"scim disabled", true, true, "New", http.StatusForbidden, "SCIM is disabled for the organization"},
		{"duplicate name", true, false, "Taken", http.StatusConflict, "Group with name 'Taken' already exists in the organization"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			g := newGroupFixture(t, tc.planHasGroups)
			g.seed(t, "Taken")
			before := g.snapshot()
			orgID := g.orgID
			if tc.useDisabled {
				orgID = g.off
			}
			_, err := g.svc.CreateGroup(t.Context(), orgID, tc.displayName, []string{g.alice})
			if tc.status == http.StatusBadRequest {
				if err == nil || err.Error() != tc.detail {
					t.Fatalf("expected plan refusal, got %v", err)
				}
			} else {
				assertRefusal(t, err, tc.status, tc.detail, "")
			}
			g.assertUnchanged(t, before)
		})
	}
}

func TestReplaceGroupReconcilesMembersAndName(t *testing.T) {
	g := newGroupFixture(t, true)
	id := g.seed(t, "Eng", g.alice)
	written, err := g.svc.ReplaceGroup(t.Context(), g.orgID, id.String(), "Platform", []string{g.bob, g.stray})
	if err != nil {
		t.Fatal(err)
	}
	if written.Group.Name != "Platform" || !reflect.DeepEqual(memberIDs(written.Members), []string{g.bob}) {
		t.Fatalf("written = %+v", written)
	}
	if len(g.events.recorded) != 1 || g.events.recorded[0].eventType != eventmodels.EventReplaceGroup {
		t.Fatalf("events = %+v", g.events.recorded)
	}
}

func TestReplaceGroupRefusals(t *testing.T) {
	g := newGroupFixture(t, true)
	id := g.seed(t, "Eng", g.alice)
	g.seed(t, "Taken")
	before := g.snapshot()

	_, err := g.svc.ReplaceGroup(t.Context(), g.orgID, "not-a-uuid", "Eng", nil)
	assertRefusal(t, err, http.StatusNotFound, "Group Not Found", "")
	_, err = g.svc.ReplaceGroup(t.Context(), g.orgID, uuid.NewString(), "Eng", nil)
	assertRefusal(t, err, http.StatusNotFound, "Group Not Found", "")
	_, err = g.svc.ReplaceGroup(t.Context(), g.orgID, id.String(), "Taken", nil)
	assertRefusal(t, err, http.StatusConflict, "Group with name 'Taken' already exists in the organization", "uniqueness")
	g.assertUnchanged(t, before)

	noPlan := newGroupFixture(t, false)
	id = noPlan.seed(t, "Eng")
	_, err = noPlan.svc.ReplaceGroup(t.Context(), noPlan.orgID, id.String(), "Other", nil)
	if err == nil || err.Error() != updatePlanRefusal {
		t.Fatalf("expected plan refusal, got %v", err)
	}
}

func TestPatchGroup(t *testing.T) {
	g := newGroupFixture(t, true)
	id := g.seed(t, "Eng", g.alice)
	written, err := g.svc.PatchGroup(t.Context(), g.orgID, id.String(), []models.PatchOperation{
		{Op: "add", Path: "members", Value: []any{map[string]any{"value": g.bob}, map[string]any{"value": g.stray}}, HasValue: true},
		{Op: "remove", Path: `members[value eq "` + g.alice + `"]`},
		{Op: "replace", Path: "displayName", Value: "Platform", HasValue: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	if written.Group.Name != "Platform" || !reflect.DeepEqual(memberIDs(written.Members), []string{g.bob}) {
		t.Fatalf("written = %+v", written)
	}
	if len(g.events.recorded) != 1 || g.events.recorded[0].eventType != eventmodels.EventUpdateGroup {
		t.Fatalf("events = %+v", g.events.recorded)
	}
}

func TestPatchGroupRemovingEveryMemberEmptiesTheGroup(t *testing.T) {
	g := newGroupFixture(t, true)
	id := g.seed(t, "Eng", g.alice)
	written, err := g.svc.PatchGroup(t.Context(), g.orgID, id.String(), []models.PatchOperation{{Op: "remove", Path: "members"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(written.Members) != 0 {
		t.Fatalf("members = %+v", written.Members)
	}
}

func TestPatchGroupRefusalsLeaveTheGroup(t *testing.T) {
	g := newGroupFixture(t, true)
	id := g.seed(t, "Eng", g.alice)
	before := g.snapshot()
	_, err := g.svc.PatchGroup(t.Context(), g.orgID, id.String(), []models.PatchOperation{
		{Op: "add", Path: "members", Value: []any{map[string]any{"value": g.bob}}, HasValue: true},
		{Op: "remove"},
	})
	assertRefusal(t, err, http.StatusBadRequest, `Missing path in "remove" patch operation`, "noTarget")
	_, err = g.svc.PatchGroup(t.Context(), g.orgID, id.String(), []models.PatchOperation{{Op: "replace", Path: "displayName", Value: 5.0, HasValue: true}})
	assertRefusal(t, err, http.StatusBadRequest, "displayName must be a string", "invalidValue")
	g.assertUnchanged(t, before)
}

func (f *fakeGroupWriter) DeleteGroup(_ context.Context, _, groupID uuid.UUID) (*models.Group, error) {
	current, ok := f.groups[groupID]
	if !ok {
		return nil, nil
	}
	delete(f.groups, groupID)
	return &current.Group, nil
}

func TestDeleteGroup(t *testing.T) {
	g := newGroupFixture(t, true)
	id := g.seed(t, "Eng", g.alice)
	if err := g.svc.DeleteGroup(t.Context(), g.orgID, id.String()); err != nil {
		t.Fatal(err)
	}
	if _, ok := g.writer.groups[id]; ok {
		t.Fatal("group was not deleted")
	}
	if err := g.svc.DeleteGroup(t.Context(), g.orgID, "not-a-uuid"); err != nil {
		t.Fatal(err)
	}
	want := []recordedEvent{
		{eventmodels.EventDeleteGroup, map[string]any{"deleted": true, "groupName": "Eng"}},
		{eventmodels.EventDeleteGroup, map[string]any{"deleted": false, "groupId": "not-a-uuid", "detail": "No matching group; nothing was deleted"}},
	}
	if !reflect.DeepEqual(g.events.recorded, want) {
		t.Fatalf("events = %+v", g.events.recorded)
	}
}

func TestDeleteGroupRefusalsLeaveTheGroup(t *testing.T) {
	g := newGroupFixture(t, true)
	id := g.seed(t, "Eng", g.alice)
	before := g.snapshot()
	assertRefusal(t, g.svc.DeleteGroup(t.Context(), g.off, id.String()), http.StatusForbidden, "SCIM is disabled for the organization", "")
	assertRefusal(t, g.svc.DeleteGroup(t.Context(), uuid.New(), id.String()), http.StatusNotFound, "Organization Not Found", "")
	g.assertUnchanged(t, before)
}
