package service

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/store"
	scimtokentest "github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakePermission struct{ denied map[Action]bool }

func (p *fakePermission) AssertScim(_ context.Context, actor *auth.Identity, orgID uuid.UUID, action Action) error {
	if orgID != actor.OrgID || p.denied[action] {
		return errutil.Forbidden("You are not allowed to %s on scim", action).WithName("PermissionDenied")
	}
	return nil
}

type fakeLicense struct{ features map[string]any }

func (l *fakeLicense) plan() *licensemodels.Plan {
	plan, err := licensemodels.RestorePlan(l.features)
	if err != nil {
		panic(err)
	}
	return plan
}

func (l *fakeLicense) GetPlan(context.Context, uuid.UUID) *licensemodels.Plan { return l.plan() }

func (l *fakeLicense) GetResourceLimits(context.Context, uuid.UUID) licensemodels.ResourceLimits {
	return licensemodels.ResourceLimitsFromPlan(l.plan())
}

type fakeDirectory struct {
	admins map[uuid.UUID][]string
	names  map[uuid.UUID]string
}

func (d *fakeDirectory) ListAdminEmails(context.Context, []uuid.UUID) (map[uuid.UUID][]string, error) {
	return d.admins, nil
}

func (d *fakeDirectory) ListOrgNames(context.Context, []uuid.UUID) (map[uuid.UUID]string, error) {
	return d.names, nil
}

type fakeMailer struct {
	sent    []mail.Message
	failFor string
}

func (m *fakeMailer) SendMail(_ context.Context, message mail.Message) (mail.Result, error) {
	if m.failFor != "" && message.Substitutions.(map[string]any)["tokenDescription"] == m.failFor {
		return mail.Result{}, errors.New("smtp down")
	}
	m.sent = append(m.sent, message)
	return mail.Result{}, nil
}

type fixture struct {
	svc        *Service
	tokens     *scimtokentest.FakeTokenStore
	events     *scimtokentest.FakeEventStore
	permission *fakePermission
	license    *fakeLicense
	directory  *fakeDirectory
	mailer     *fakeMailer
	actor      *auth.Identity
}

func setup(t *testing.T) *fixture {
	t.Helper()
	orgID := uuid.New()
	f := &fixture{
		tokens:     scimtokentest.NewFakeTokenStore(),
		events:     scimtokentest.NewFakeEventStore(),
		permission: &fakePermission{denied: map[Action]bool{}},
		license:    &fakeLicense{features: map[string]any{"scim": true}},
		directory:  &fakeDirectory{admins: map[uuid.UUID][]string{}, names: map[uuid.UUID]string{orgID: "Acme"}},
		mailer:     &fakeMailer{},
		actor:      &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID, RootOrgID: orgID},
	}
	f.svc = New(t.Context(), slog.New(slog.DiscardHandler), &Deps{
		Tokens: f.tokens, Events: f.events,
		EventRunner: pgtx.NewInMemoryRunner[store.EventStore](f.events, func() func() { return func() {} }),
		Permission:  f.permission, License: f.license, Directory: f.directory, Mailer: f.mailer,
		AuthSecret: []byte("test-secret"), SiteURL: "https://app.example.com",
	})
	return f
}

func (f *fixture) count(t *testing.T) int {
	t.Helper()
	tokens, err := f.tokens.ListByOrgID(t.Context(), f.actor.OrgID)
	if err != nil {
		t.Fatal(err)
	}
	return len(tokens)
}

func assertRefused(t *testing.T, err error, status int, message string) {
	t.Helper()
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Status != status || (message != "" && appErr.Message != message) {
		t.Fatalf("got %v, want %d %q", err, status, message)
	}
}

func TestCreateToken(t *testing.T) {
	t.Run("stores the token and returns a bearer token signed over its id", func(t *testing.T) {
		f := setup(t)
		bearer, err := f.svc.CreateToken(t.Context(), f.actor, f.actor.OrgID, "okta", 30)
		if err != nil {
			t.Fatal(err)
		}
		claims := jwt.MapClaims{}
		if _, err := jwt.ParseWithClaims(bearer, claims, func(*jwt.Token) (any, error) { return []byte("test-secret"), nil }); err != nil {
			t.Fatal(err)
		}
		if claims["authTokenType"] != "scimToken" {
			t.Fatalf("claims = %v", claims)
		}
		check, err := f.svc.CheckToken(t.Context(), claims["scimTokenId"].(string))
		if err != nil || check.Status != TokenValid || check.OrgID != f.actor.OrgID {
			t.Fatalf("got %+v %v", check, err)
		}
	})

	rejections := []struct {
		name    string
		arrange func(*fixture)
		status  int
		message string
	}{
		{"refuses an actor without scim:create", func(f *fixture) { f.permission.denied[ActionCreate] = true }, http.StatusForbidden, ""},
		{
			"refuses a plan without SCIM", func(f *fixture) { f.license.features = map[string]any{} }, http.StatusBadRequest,
			"Failed to create a SCIM token due to plan restriction. Upgrade plan to create a SCIM token.",
		},
		{
			"refuses past the plan's token limit", func(f *fixture) { f.license.features["platformScimTokensPerOrgLimit"] = 1 }, http.StatusBadRequest,
			"Your organization and its sub-organizations already have the maximum of 1 SCIM tokens. Delete SCIM tokens you no longer use before creating another.",
		},
	}
	for _, tc := range rejections {
		t.Run(tc.name, func(t *testing.T) {
			f := setup(t)
			if _, err := f.svc.CreateToken(t.Context(), f.actor, f.actor.OrgID, "first", 0); err != nil {
				t.Fatal(err)
			}
			tc.arrange(f)
			_, err := f.svc.CreateToken(t.Context(), f.actor, f.actor.OrgID, "second", 0)
			assertRefused(t, err, tc.status, tc.message)
			if f.count(t) != 1 {
				t.Fatal("a token was stored")
			}
		})
	}
}

func TestListAndDeleteToken(t *testing.T) {
	f := setup(t)
	mine, _ := f.tokens.Insert(t.Context(), models.NewToken(f.actor.OrgID, "mine", 0, time.Now()))
	theirs, _ := f.tokens.Insert(t.Context(), models.NewToken(uuid.New(), "theirs", 0, time.Now()))

	listed, err := f.svc.ListTokens(t.Context(), f.actor, f.actor.OrgID)
	if err != nil || len(listed) != 1 || listed[0].ID() != mine.ID() {
		t.Fatalf("got %+v %v", listed, err)
	}
	_, err = f.svc.ListTokens(t.Context(), f.actor, theirs.OrgID())
	assertRefused(t, err, http.StatusForbidden, "")

	for _, id := range []string{theirs.ID(), uuid.NewString(), "nope"} {
		_, err := f.svc.DeleteToken(t.Context(), f.actor, id)
		assertRefused(t, err, http.StatusNotFound, "SCIM token with ID '"+id+"' not found")
	}
	if found, _ := f.tokens.FindByID(t.Context(), theirs.ID(), pgtx.Primary); found == nil {
		t.Fatal("another org's token was deleted")
	}

	f.permission.denied[ActionDelete] = true
	_, err = f.svc.DeleteToken(t.Context(), f.actor, mine.ID())
	assertRefused(t, err, http.StatusForbidden, "")
	if f.count(t) != 1 {
		t.Fatal("token deleted without permission")
	}

	f.permission.denied[ActionDelete] = false
	deleted, err := f.svc.DeleteToken(t.Context(), f.actor, mine.ID())
	if err != nil || deleted.ID() != mine.ID() || f.count(t) != 0 {
		t.Fatalf("got %+v %v", deleted, err)
	}
}

func TestCheckToken(t *testing.T) {
	f := setup(t)
	expired, _ := f.tokens.Insert(t.Context(), models.NewToken(f.actor.OrgID, "old", 1, time.Now().AddDate(0, 0, -2)))
	if check, err := f.svc.CheckToken(t.Context(), expired.ID()); err != nil || check.Status != TokenExpired {
		t.Fatalf("got %+v %v", check, err)
	}
	if check, err := f.svc.CheckToken(t.Context(), uuid.NewString()); err != nil || check.Status != TokenUnknown {
		t.Fatalf("got %+v %v", check, err)
	}
}

func TestEvents(t *testing.T) {
	f := setup(t)
	if err := f.svc.RecordEvent(t.Context(), f.actor.OrgID, models.EventCreateUser, map[string]any{"userName": "a"}); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.RecordEvent(t.Context(), uuid.New(), models.EventCreateUser, map[string]any{}); err != nil {
		t.Fatal(err)
	}
	events, err := f.svc.ListEvents(t.Context(), f.actor, EventQuery{})
	if err != nil || len(events) != 1 || *events[0].EventType != "create-user" {
		t.Fatalf("got %+v %v", events, err)
	}

	_, err = f.svc.ListEvents(t.Context(), f.actor, EventQuery{Since: "soon"})
	assertRefused(t, err, http.StatusBadRequest, "Invalid duration 'soon'. Use a duration such as 1d or 12h.")

	f.license.features = map[string]any{}
	_, err = f.svc.ListEvents(t.Context(), f.actor, EventQuery{})
	assertRefused(t, err, http.StatusBadRequest, "Failed to get SCIM events due to plan restriction. Upgrade plan to get SCIM events.")

	f.permission.denied[ActionRead] = true
	_, err = f.svc.ListEvents(t.Context(), f.actor, EventQuery{})
	assertRefused(t, err, http.StatusForbidden, "")
}

func TestNotifyExpiringTokens(t *testing.T) {
	f := setup(t)
	orgID, adminless := f.actor.OrgID, uuid.New()
	f.directory.admins[orgID] = []string{"admin@acme.test"}
	created := time.Now().AddDate(0, 0, -27)
	sent, _ := f.tokens.Insert(t.Context(), models.NewToken(orgID, "okta", 30, created))
	failed, _ := f.tokens.Insert(t.Context(), models.NewToken(orgID, "broken", 30, created))
	orphan, _ := f.tokens.Insert(t.Context(), models.NewToken(adminless, "orphan", 30, created))
	_, _ = f.tokens.Insert(t.Context(), models.NewToken(orgID, "fresh", 30, time.Now()))
	f.mailer.failFor = "broken"

	processed, err := f.svc.notifyExpiringTokens(t.Context())
	if err != nil || processed != 2 {
		t.Fatalf("processed = %d %v", processed, err)
	}
	if len(f.mailer.sent) != 1 {
		t.Fatalf("sent %d mails", len(f.mailer.sent))
	}
	message := f.mailer.sent[0]
	vars := message.Substitutions.(map[string]any)
	if message.SubjectLine != "SCIM Token Expiry Notice" || message.Template != mail.TemplateScimTokenExpired ||
		message.Recipients[0] != "admin@acme.test" || vars["orgName"] != "Acme" ||
		vars["url"] != "https://app.example.com/organizations/"+orgID.String()+"/settings?selectedTab=provisioning-settings" ||
		!vars["expiringOn"].(time.Time).Equal(created.Add(30*24*time.Hour)) {
		t.Fatalf("got %+v", message)
	}
	for id, want := range map[string]bool{sent.ID(): true, failed.ID(): false, orphan.ID(): false} {
		token, _ := f.tokens.FindByID(t.Context(), id, pgtx.Primary)
		if token.IsExpiryNotified() != want {
			t.Fatalf("token %s notified = %v", token.Description(), !want)
		}
	}

	// A token already mailed about is not mailed again.
	f.mailer.failFor = ""
	if _, err := f.svc.notifyExpiringTokens(t.Context()); err != nil || len(f.mailer.sent) != 2 {
		t.Fatalf("sent %d mails, %v", len(f.mailer.sent), err)
	}
}

func TestParseDuration(t *testing.T) {
	for value, want := range map[string]time.Duration{"1d": 24 * time.Hour, "12h": 12 * time.Hour, "90": 90 * time.Millisecond, "2 weeks": 14 * 24 * time.Hour, "1.5m": 90 * time.Second} {
		if got, ok := parseDuration(value); !ok || got != want {
			t.Errorf("parseDuration(%q) = %v %v", value, got, ok)
		}
	}
	for _, value := range []string{"", "soon", "1 fortnight"} {
		if _, ok := parseDuration(value); ok {
			t.Errorf("parseDuration(%q) parsed", value)
		}
	}
}
