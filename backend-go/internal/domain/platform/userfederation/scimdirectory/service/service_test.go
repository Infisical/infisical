package service

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	scimdirectorytest "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/testing"
	eventmodels "github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/models"
)

type fakeOrgs map[uuid.UUID]*Org

func (f fakeOrgs) FindScimOrg(_ context.Context, orgID uuid.UUID) (*Org, error) { return f[orgID], nil }

type recordedEvent struct {
	eventType eventmodels.EventType
	payload   map[string]any
}

type fakeEvents struct{ recorded []recordedEvent }

func (f *fakeEvents) RecordEvent(_ context.Context, _ uuid.UUID, eventType eventmodels.EventType, payload map[string]any) error {
	f.recorded = append(f.recorded, recordedEvent{eventType, payload})
	return nil
}

type fixture struct {
	svc    *Service
	store  *scimdirectorytest.FakeStore
	events *fakeEvents
	orgID  uuid.UUID
	subOrg uuid.UUID
	off    uuid.UUID
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{store: scimdirectorytest.NewFakeStore(), events: &fakeEvents{}, orgID: uuid.New(), subOrg: uuid.New(), off: uuid.New()}
	orgs := fakeOrgs{
		f.orgID:  {IsRoot: true, ScimEnabled: true},
		f.subOrg: {IsRoot: false, ScimEnabled: true},
		f.off:    {IsRoot: true},
	}
	f.svc = New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &Deps{Store: f.store, Organizations: orgs, Events: f.events})
	return f
}

func assertRefusal(t *testing.T, err error, status int, detail, scimType string) {
	t.Helper()
	var refusal *Refusal
	if !errors.As(err, &refusal) {
		t.Fatalf("expected a SCIM refusal, got %v", err)
	}
	if refusal.Status != status || refusal.Detail != detail || refusal.ScimType != scimType {
		t.Fatalf("refusal = %+v, want %d %q %q", refusal, status, detail, scimType)
	}
}

func member(externalID *string) *models.Member {
	first := "Ada"
	return &models.Member{MembershipID: uuid.New(), UserID: uuid.New(), ExternalID: externalID, Username: "ada@example.com", FirstName: &first, IsActive: true}
}

func TestListUsers(t *testing.T) {
	f := newFixture(t)
	externalID := "idp-ada"
	aliased, plain := member(&externalID), member(nil)
	f.store.AddMember(f.orgID, aliased)
	f.store.AddMember(f.orgID, plain)
	f.store.FilterMatches[`userName eq "idp-ada"`] = []uuid.UUID{aliased.MembershipID}

	page, err := f.svc.ListUsers(t.Context(), f.orgID, 1, 1, "")
	if err != nil || len(page.Members) != 1 || page.TotalResults != 2 {
		t.Fatalf("first page = %+v, %v", page, err)
	}
	page, err = f.svc.ListUsers(t.Context(), f.orgID, 0, 0, `userName eq "idp-ada"`)
	if err != nil || len(page.Members) != 1 || page.TotalResults != 1 || page.Members[0].SCIMUserName() != "idp-ada" {
		t.Fatalf("filtered page = %+v, %v", page, err)
	}
	last := f.events.recorded[len(f.events.recorded)-1]
	if last.eventType != eventmodels.EventListUsers || last.payload["numberOfUsers"] != 1 || last.payload["filter"] != `userName eq "idp-ada"` {
		t.Fatalf("event = %+v", last)
	}
	if _, hasFilter := f.events.recorded[0].payload["filter"]; hasFilter {
		t.Fatal("an unfiltered list records no filter")
	}
}

func TestListUsersRefusals(t *testing.T) {
	f := newFixture(t)
	_, err := f.svc.ListUsers(t.Context(), uuid.New(), 1, 20, "")
	assertRefusal(t, err, http.StatusNotFound, "Organization not found", "")
	_, err = f.svc.ListUsers(t.Context(), f.subOrg, 1, 20, "")
	assertRefusal(t, err, http.StatusNotFound, "Organization not found", "")
	_, err = f.svc.ListUsers(t.Context(), f.off, 1, 20, "bad((")
	assertRefusal(t, err, http.StatusForbidden, "SCIM is disabled for the organization", "")
	_, err = f.svc.ListUsers(t.Context(), f.orgID, 1, 20, "bad((")
	assertRefusal(t, err, http.StatusBadRequest, "The filter 'bad((' could not be parsed.", "invalidFilter")
	if len(f.events.recorded) != 0 {
		t.Fatalf("a refused read records no event, got %+v", f.events.recorded)
	}
}

func TestGetUser(t *testing.T) {
	f := newFixture(t)
	known := member(nil)
	f.store.AddMember(f.orgID, known)

	found, err := f.svc.GetUser(t.Context(), f.orgID, known.MembershipID.String())
	if err != nil || found.MembershipID != known.MembershipID {
		t.Fatalf("GetUser = %+v, %v", found, err)
	}
	event := f.events.recorded[0]
	if event.eventType != eventmodels.EventGetUser || event.payload["username"] != "ada@example.com" || event.payload["email"] != "" {
		t.Fatalf("event = %+v", event)
	}
	for _, id := range []string{"nope", uuid.New().String()} {
		_, err = f.svc.GetUser(t.Context(), f.orgID, id)
		assertRefusal(t, err, http.StatusNotFound, "User not found", "")
	}
	if len(f.events.recorded) != 1 {
		t.Fatal("a missing user records no event")
	}
}

func TestListGroups(t *testing.T) {
	f := newFixture(t)
	engineers := &models.Group{ID: uuid.New(), Name: "Engineers"}
	f.store.AddGroup(f.orgID, engineers, models.GroupMember{MembershipID: uuid.New()})
	f.store.AddGroup(f.orgID, &models.Group{ID: uuid.New(), Name: "Sales"})

	page, err := f.svc.ListGroups(t.Context(), f.orgID, 1, 20, `displayName eq "Engineers"`, false)
	if err != nil || page.TotalResults != 1 || len(page.Groups) != 1 || len(page.Groups[0].Members) != 1 {
		t.Fatalf("by name = %+v, %v", page, err)
	}
	page, err = f.svc.ListGroups(t.Context(), f.orgID, 1, 20, `ID eq "`+engineers.ID.String()+`"`, true)
	if err != nil || len(page.Groups) != 1 || page.Groups[0].Members != nil {
		t.Fatalf("by id without members = %+v, %v", page, err)
	}
	page, err = f.svc.ListGroups(t.Context(), f.orgID, 1, 20, `id eq "not-a-uuid"`, false)
	if err != nil || len(page.Groups) != 0 || page.TotalResults != 0 {
		t.Fatalf("an id that is no uuid matches nothing, got %+v, %v", page, err)
	}
	page, err = f.svc.ListGroups(t.Context(), f.subOrg, 2, 20, "", false)
	if err != nil || len(page.Groups) != 0 {
		t.Fatalf("a sub-org lists its own groups, got %+v, %v", page, err)
	}
	if len(f.events.recorded) != 2 || f.events.recorded[0].eventType != eventmodels.EventListGroups {
		t.Fatalf("only lists that read members are recorded, got %+v", f.events.recorded)
	}

	unsupported := "The filter '%s' is not supported. Groups can be filtered by 'displayName eq \"<name>\"' or 'id eq \"<id>\"'."
	for _, filter := range []string{`name eq "x"`, `displayName co "x"`, `displayName eq 3`} {
		_, err = f.svc.ListGroups(t.Context(), f.orgID, 1, 20, filter, false)
		assertRefusal(t, err, http.StatusBadRequest, "The filter '"+filter+unsupported[len("The filter '%s"):], "invalidFilter")
	}
	_, err = f.svc.ListGroups(t.Context(), uuid.New(), 1, 20, "", false)
	assertRefusal(t, err, http.StatusNotFound, "Organization Not Found", "")
}

func TestGetGroup(t *testing.T) {
	f := newFixture(t)
	group := &models.Group{ID: uuid.New(), Name: "Engineers"}
	f.store.AddGroup(f.orgID, group, models.GroupMember{MembershipID: uuid.New()})

	view, err := f.svc.GetGroup(t.Context(), f.orgID, group.ID.String(), false)
	if err != nil || len(view.Members) != 1 || f.events.recorded[0].payload["numberOfMembers"] != 1 {
		t.Fatalf("GetGroup = %+v, %v, events %+v", view, err, f.events.recorded)
	}
	view, err = f.svc.GetGroup(t.Context(), f.orgID, group.ID.String(), true)
	if err != nil || view.Members != nil {
		t.Fatalf("without members = %+v, %v", view, err)
	}
	if _, counted := f.events.recorded[1].payload["numberOfMembers"]; counted {
		t.Fatal("a read without members records no member count")
	}
	_, err = f.svc.GetGroup(t.Context(), f.orgID, "nope", false)
	assertRefusal(t, err, http.StatusNotFound, "Group Not Found", "")
	_, err = f.svc.GetGroup(t.Context(), f.off, group.ID.String(), false)
	assertRefusal(t, err, http.StatusForbidden, "SCIM is disabled for the organization", "")
}
