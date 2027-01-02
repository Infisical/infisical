package service

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"reflect"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	eventmodels "github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/models"
)

type fakeUserWriter struct {
	users     map[uuid.UUID]*ProvisionedUser
	usernames map[string]uuid.UUID
	domains   map[string]bool
	changes   []UserChange
}

func (f *fakeUserWriter) FindProvisionedUser(_ context.Context, _, membershipID uuid.UUID, _ models.AliasType) (*ProvisionedUser, error) {
	user, ok := f.users[membershipID]
	if !ok {
		return nil, nil
	}
	copied := *user
	return &copied, nil
}

func (f *fakeUserWriter) ChangeUser(_ context.Context, change UserChange) error {
	f.changes = append(f.changes, change)
	return nil
}

func (f *fakeUserWriter) FindUserIDByUsername(_ context.Context, username string) (*uuid.UUID, error) {
	if id, ok := f.usernames[username]; ok {
		return &id, nil
	}
	return nil, nil
}

func (f *fakeUserWriter) HasVerifiedEmailDomain(_ context.Context, _ uuid.UUID, domain string) (bool, error) {
	return f.domains[domain], nil
}

type userFixture struct {
	*fixture
	writer     *fakeUserWriter
	member     uuid.UUID
	unaliased  uuid.UUID
	enforced   uuid.UUID
	noSSO      uuid.UUID
	disabledSS uuid.UUID
}

func newUserFixture(t *testing.T) *userFixture {
	t.Helper()
	f := newFixture(t)
	u := &userFixture{fixture: f, member: uuid.New(), unaliased: uuid.New(), enforced: uuid.New(), noSSO: uuid.New(), disabledSS: uuid.New()}
	email, first := "ada@acme.com", "Ada"
	u.writer = &fakeUserWriter{
		users: map[uuid.UUID]*ProvisionedUser{
			u.member:    {MembershipID: u.member, UserID: uuid.New(), IsActive: true, Email: &email, Username: email, FirstName: &first, Aliases: []UserAlias{{ID: uuid.New(), ExternalID: "ada"}}},
			u.unaliased: {MembershipID: u.unaliased, UserID: uuid.New(), IsActive: true, Username: "bob@acme.com"},
		},
		usernames: map[string]uuid.UUID{"taken@acme.com": uuid.New()},
		domains:   map[string]bool{"acme.com": true},
	}
	orgs := fakeOrgs{
		f.orgID:      {IsRoot: true, ScimEnabled: true, SignsInWithSAMLOrOIDC: true},
		u.enforced:   {IsRoot: true, ScimEnabled: true, SignsInWithSAMLOrOIDC: true, AuthEnforced: true},
		u.noSSO:      {IsRoot: true, ScimEnabled: true},
		u.disabledSS: {IsRoot: true, SignsInWithSAMLOrOIDC: true},
	}
	f.svc = New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &Deps{Store: f.store, Organizations: orgs, Events: f.events, Users: u.writer})
	return u
}

func (u *userFixture) assertNothingWritten(t *testing.T) {
	t.Helper()
	if len(u.writer.changes) != 0 || len(u.events.recorded) != 0 {
		t.Fatalf("refused write changed state: changes %+v, events %+v", u.writer.changes, u.events.recorded)
	}
}

func TestPatchUserDeactivates(t *testing.T) {
	u := newUserFixture(t)
	patched, err := u.svc.PatchUser(t.Context(), u.orgID, u.member.String(), []models.PatchOperation{
		{Op: "Replace", Path: "active", Value: "False", HasValue: true},
		{Op: "replace", Path: "name.familyName", Value: "Lovelace", HasValue: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	if patched.Member.IsActive || *patched.Member.LastName != "Lovelace" || *patched.Member.ExternalID != "ada" {
		t.Fatalf("patched = %+v", patched.Member)
	}
	change := u.writer.changes[0]
	if !change.Deactivating || change.Active || *change.FirstName != "Ada" || *change.LastName != "Lovelace" || change.NewEmail != "" {
		t.Fatalf("change = %+v", change)
	}
	want := map[string]any{"active": "False", "firstName": "Ada", "lastName": "Lovelace", "email": "ada"}
	if u.events.recorded[0].eventType != eventmodels.EventUpdateUser || !reflect.DeepEqual(u.events.recorded[0].payload, want) {
		t.Fatalf("events = %+v", u.events.recorded)
	}
}

func TestPatchUserEmailChangeNeedsEnforcedSSO(t *testing.T) {
	u := newUserFixture(t)
	ops := []models.PatchOperation{{Op: "replace", Path: `emails[type eq "work"].value`, Value: "ADA.L@acme.com", HasValue: true}}
	_, err := u.svc.PatchUser(t.Context(), u.orgID, u.member.String(), ops)
	assertRefusal(t, err, http.StatusBadRequest, "Email cannot be changed. Enable SSO enforcement for this organization to let your identity provider manage member email addresses.", "")
	u.assertNothingWritten(t)

	if _, err := u.svc.PatchUser(t.Context(), u.enforced, u.member.String(), ops); err != nil {
		t.Fatal(err)
	}
	if u.writer.changes[0].NewEmail != "ada.l@acme.com" {
		t.Fatalf("change = %+v", u.writer.changes[0])
	}
}

func TestReplaceUser(t *testing.T) {
	u := newUserFixture(t)
	first := "Augusta"
	member, err := u.svc.ReplaceUser(t.Context(), u.orgID, u.member.String(), UserReplacement{UserName: "ada.l", FirstName: &first, Email: "ADA@acme.com", Active: true})
	if err != nil {
		t.Fatal(err)
	}
	if *member.FirstName != "Augusta" || member.SCIMUserName() != "ada.l" || *member.Email != "ada@acme.com" {
		t.Fatalf("member = %+v", member)
	}
	if change := u.writer.changes[0]; *change.ExternalID != "ada.l" || change.Deactivating || change.NewEmail != "" {
		t.Fatalf("change = %+v", change)
	}
	want := map[string]any{"username": "ada.l", "active": true, "firstName": "Augusta", "email": "ada@acme.com", "previousUserName": "ada"}
	if u.events.recorded[0].eventType != eventmodels.EventReplaceUser || !reflect.DeepEqual(u.events.recorded[0].payload, want) {
		t.Fatalf("events = %+v", u.events.recorded)
	}
}

func TestUserChangeRefusals(t *testing.T) {
	u := newUserFixture(t)
	cases := []struct {
		name       string
		orgID      uuid.UUID
		membership string
		email      string
		status     int
		detail     string
		scimType   string
	}{
		{"no saml or oidc", u.noSSO, u.member.String(), "", http.StatusBadRequest, "Neither SAML or OIDC SSO is configured", ""},
		{"unknown membership", u.orgID, uuid.NewString(), "", http.StatusNotFound, "User not found", ""},
		{"invalid membership id", u.orgID, "nope", "", http.StatusNotFound, "User not found", ""},
		{"scim disabled", u.disabledSS, u.member.String(), "", http.StatusForbidden, "SCIM is disabled for the organization", ""},
		{"no alias", u.orgID, u.unaliased.String(), "", http.StatusNotFound, "User alias not found", ""},
		{"invalid email", u.enforced, u.member.String(), "bad@", http.StatusBadRequest, "'bad@' is not a valid email address", "invalidValue"},
		{"unverified domain", u.enforced, u.member.String(), "ada@other.com", http.StatusBadRequest, "'ada@other.com' is not on a verified email domain for this organization. Add and verify the domain in Infisical, then retry.", "invalidValue"},
		{"email of another account", u.enforced, u.member.String(), "taken@acme.com", http.StatusConflict, "An Infisical account already exists for 'taken@acme.com'. Remove or merge that account before changing this user's email.", "uniqueness"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := u.svc.ReplaceUser(t.Context(), tc.orgID, tc.membership, UserReplacement{UserName: "ada", Email: tc.email, Active: true})
			assertRefusal(t, err, tc.status, tc.detail, tc.scimType)
			u.assertNothingWritten(t)
		})
	}
}

func TestPatchUserRejectsBadPatchUnchanged(t *testing.T) {
	u := newUserFixture(t)
	_, err := u.svc.PatchUser(t.Context(), u.orgID, u.member.String(), []models.PatchOperation{{Op: "remove"}})
	assertRefusal(t, err, http.StatusBadRequest, `Missing path in "remove" patch operation`, "noTarget")
	u.assertNothingWritten(t)
}
