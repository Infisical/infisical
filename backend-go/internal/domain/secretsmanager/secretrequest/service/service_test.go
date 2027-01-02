package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrequest/service"
	secretrequesttest "github.com/infisical/api/internal/domain/secretsmanager/secretrequest/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
)

type orgAccess struct{ members map[uuid.UUID]uuid.UUID }

func (o orgAccess) AssertMember(_ context.Context, actor *auth.Identity, orgID uuid.UUID) error {
	if o.members[actor.ActorID] != orgID {
		return errutil.Forbidden("You are not allowed to access this resource").WithName("PermissionDenied")
	}
	return nil
}

type rootKey struct{}

func (rootKey) Encrypt(p []byte) ([]byte, error) { return append([]byte("enc:"), p...), nil }
func (rootKey) Decrypt(c []byte) ([]byte, error) { return []byte(strings.TrimPrefix(string(c), "enc:")), nil }

type users map[uuid.UUID]string

func (u users) Username(_ context.Context, id uuid.UUID) (string, bool, error) {
	name, ok := u[id]
	return name, ok, nil
}

type branding struct{ config *models.Branding }

func (b branding) Branding(context.Context, uuid.UUID) (*models.Branding, error) { return b.config, nil }
func (b branding) BrandAsset(context.Context, uuid.UUID, models.AssetType) (*models.Asset, error) {
	return nil, nil //nolint:nilnil // none configured
}

type mailer struct {
	sent []mail.Message
	fail bool
}

func (m *mailer) SendMail(_ context.Context, msg mail.Message) (mail.Result, error) {
	if m.fail {
		return mail.Result{}, errors.New("smtp down")
	}
	m.sent = append(m.sent, msg)
	return mail.Result{}, nil
}

type env struct {
	svc       *service.Service
	store     *secretrequesttest.FakeStore
	mailer    *mailer
	org       uuid.UUID
	requester *auth.Identity
	member    *auth.Identity
	outsider  *auth.Identity
	now       time.Time
}

func newEnv(t *testing.T) *env {
	t.Helper()
	e := &env{store: secretrequesttest.NewFakeStore(), mailer: &mailer{}, org: uuid.New(), now: time.Now()}
	other := uuid.New()
	e.requester = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: e.org}
	e.member = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: e.org}
	e.outsider = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: other}
	e.store.AddOrg(e.org, "Acme")
	e.store.AddUser(e.requester.ActorID, "requester@acme.test", nil, nil)
	e.svc = service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: e.store, RootKey: rootKey{}, Mailer: e.mailer, SiteURL: "https://app.test",
		OrgAccess: orgAccess{members: map[uuid.UUID]uuid.UUID{e.requester.ActorID: e.org, e.member.ActorID: e.org, e.outsider.ActorID: other}},
		Users:     users{e.requester.ActorID: "requester@acme.test", e.member.ActorID: "member@acme.test"},
		Branding:  branding{config: &models.Branding{HasLogo: true}},
		Now:       func() time.Time { return e.now },
	})
	return e
}

func (e *env) create(t *testing.T, access models.AccessType) string {
	t.Helper()
	name := "db password"
	req, err := e.svc.Create(t.Context(), e.requester, service.CreateInput{Name: &name, AccessType: access, Lifetime: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	return req.ID().String()
}

func assertStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || (message != "" && e.Message != message) {
		t.Fatalf("want %d %q, got %v", status, message, err)
	}
}

func TestCreate(t *testing.T) {
	e := newEnv(t)
	id := e.create(t, models.AccessOrganization)
	found, _ := e.store.FindRequest(t.Context(), id)
	if found == nil || found.HasValue() || *found.Record().UserID != e.requester.ActorID || *found.OrgID() != e.org {
		t.Fatalf("stored: %+v", found)
	}

	t.Run("lifetime outside 5 minutes to 30 days is refused and nothing is stored", func(t *testing.T) {
		for lifetime, message := range map[time.Duration]string{
			31 * 24 * time.Hour: "Expiration date cannot be more than 30 days",
			time.Minute:         "Expiration time cannot be less than 5 mins",
			-time.Minute:        "Expiration date cannot be in the past",
		} {
			_, err := e.svc.Create(t.Context(), e.requester, service.CreateInput{AccessType: models.AccessAnyone, Lifetime: lifetime})
			assertStatus(t, err, http.StatusBadRequest, message)
		}
		if n, _ := e.store.CountByOwner(t.Context(), e.org.String(), models.Owner{ID: e.requester.ActorID}); n != 1 {
			t.Fatalf("count = %d", n)
		}
	})
}

func TestValidateLifetime(t *testing.T) {
	if got := models.ValidateLifetime(float64((31 * 24 * time.Hour).Milliseconds())); len(got) != 1 || got[0] != "Expiration time cannot exceed 30 days" {
		t.Fatal(got)
	}
	if got := models.ValidateLifetime(1000); len(got) != 1 || got[0] != "Expiration time cannot be less than 5 minutes" {
		t.Fatal(got)
	}
	if got := models.ValidateLifetime(float64(time.Hour.Milliseconds())); len(got) != 0 {
		t.Fatal(got)
	}
}

func TestGet(t *testing.T) {
	e := newEnv(t)
	orgOnly, anyone := e.create(t, models.AccessOrganization), e.create(t, models.AccessAnyone)

	_, err := e.svc.Get(t.Context(), nil, uuid.NewString())
	assertStatus(t, err, http.StatusNotFound, "")
	_, err = e.svc.Get(t.Context(), nil, orgOnly)
	assertStatus(t, err, http.StatusUnauthorized, "You are not allowed to access this resource")
	_, err = e.svc.Get(t.Context(), e.outsider, orgOnly)
	assertStatus(t, err, http.StatusForbidden, "")

	view, err := e.svc.Get(t.Context(), e.member, orgOnly)
	if err != nil || view.Request == nil || view.Expired || view.IsValueSet || view.BrandingConfig == nil {
		t.Fatalf("member view: %+v %v", view, err)
	}
	if r := view.Request.Record().Requester; r == nil || r.Username != "requester@acme.test" || r.OrganizationName != "Acme" {
		t.Fatalf("requester: %+v", r)
	}
	if view, err := e.svc.Get(t.Context(), nil, anyone); err != nil || view.Request == nil {
		t.Fatalf("anonymous view of an anyone request: %+v %v", view, err)
	}

	e.now = e.now.Add(2 * time.Hour)
	view, err = e.svc.Get(t.Context(), e.member, orgOnly)
	if err != nil || !view.Expired || view.Request != nil || view.IsValueSet || view.BrandingConfig == nil {
		t.Fatalf("expired view: %+v %v", view, err)
	}
}

func TestSetValue(t *testing.T) {
	e := newEnv(t)
	id := e.create(t, models.AccessOrganization)
	unchanged := func(t *testing.T) {
		t.Helper()
		if found, _ := e.store.FindRequest(t.Context(), id); found.HasValue() {
			t.Fatal("rejected set-value stored a value")
		}
	}

	t.Run("anonymous and outsiders are refused", func(t *testing.T) {
		_, err := e.svc.SetValue(t.Context(), nil, id, "v")
		assertStatus(t, err, http.StatusUnauthorized, "")
		_, err = e.svc.SetValue(t.Context(), e.outsider, id, "v")
		assertStatus(t, err, http.StatusForbidden, "")
		unchanged(t)
	})
	t.Run("too long", func(t *testing.T) {
		_, err := e.svc.SetValue(t.Context(), e.member, id, strings.Repeat("x", models.MaxValueLength+1))
		assertStatus(t, err, http.StatusBadRequest, "Shared secret value is too long")
		unchanged(t)
	})
	t.Run("a failed mail leaves the request open", func(t *testing.T) {
		e.mailer.fail = true
		defer func() { e.mailer.fail = false }()
		if _, err := e.svc.SetValue(t.Context(), e.member, id, "v"); err == nil {
			t.Fatal("want mail error")
		}
		unchanged(t)
	})
	t.Run("stores the encrypted value and mails the requester once", func(t *testing.T) {
		updated, err := e.svc.SetValue(t.Context(), e.member, id, "hunter2")
		if err != nil || string(updated.EncryptedSecret()) != "enc:hunter2" {
			t.Fatalf("SetValue: %+v %v", updated, err)
		}
		if len(e.mailer.sent) != 1 || e.mailer.sent[0].Recipients[0] != "requester@acme.test" || e.mailer.sent[0].Template != mail.TemplateSecretRequestCompleted {
			t.Fatalf("mail: %+v", e.mailer.sent)
		}
		subs := e.mailer.sent[0].Substitutions.(map[string]any)
		if subs["respondentUsername"] != "member@acme.test" ||
			subs["secretRequestUrl"] != "https://app.test/organizations/"+e.org.String()+"/projects/secret-management/secret-sharing?selectedTab=request-secret" {
			t.Fatalf("substitutions: %+v", subs)
		}
		_, err = e.svc.SetValue(t.Context(), e.member, id, "other")
		assertStatus(t, err, http.StatusBadRequest, "Secret request already has a value set")
		if found, _ := e.store.FindRequest(t.Context(), id); string(found.EncryptedSecret()) != "enc:hunter2" {
			t.Fatal("second set-value overwrote the value")
		}
	})
	t.Run("expired", func(t *testing.T) {
		other := e.create(t, models.AccessAnyone)
		e.now = e.now.Add(2 * time.Hour)
		defer func() { e.now = e.now.Add(-2 * time.Hour) }()
		_, err := e.svc.SetValue(t.Context(), nil, other, "v")
		assertStatus(t, err, http.StatusForbidden, "Access denied: Secret request has expired")
	})
}

func TestReveal(t *testing.T) {
	e := newEnv(t)
	id := e.create(t, models.AccessOrganization)
	_, err := e.svc.Reveal(t.Context(), e.requester, id)
	assertStatus(t, err, http.StatusBadRequest, "Secret request has no value set")
	if _, err := e.svc.SetValue(t.Context(), e.member, id, "hunter2"); err != nil {
		t.Fatal(err)
	}
	_, err = e.svc.Reveal(t.Context(), e.member, id)
	var forbidden *errutil.Error
	if !errors.As(err, &forbidden) || forbidden.Name != "User does not have permission to access this secret request" {
		t.Fatalf("member reveal: %v", err)
	}
	revealed, err := e.svc.Reveal(t.Context(), e.requester, id)
	if err != nil || revealed.Value != "hunter2" {
		t.Fatalf("Reveal: %+v %v", revealed, err)
	}
	_, err = e.svc.Reveal(t.Context(), e.requester, uuid.NewString())
	assertStatus(t, err, http.StatusNotFound, "")
}

func TestDeleteAndList(t *testing.T) {
	e := newEnv(t)
	id := e.create(t, models.AccessOrganization)
	e.create(t, models.AccessAnyone)

	_, err := e.svc.Delete(t.Context(), e.member, id)
	assertStatus(t, err, http.StatusForbidden, "User does not have permission to delete shared secret")
	_, err = e.svc.Delete(t.Context(), e.requester, uuid.NewString())
	assertStatus(t, err, http.StatusNotFound, "")
	if requests, total, err := e.svc.List(t.Context(), e.requester, 0, 25); err != nil || total != 2 || len(requests) != 2 {
		t.Fatalf("rejected delete changed the list: %d %v", total, err)
	}

	deleted, err := e.svc.Delete(t.Context(), e.requester, id)
	if err != nil || deleted.PublicID != id {
		t.Fatalf("Delete: %+v %v", deleted, err)
	}
	if requests, total, err := e.svc.List(t.Context(), e.requester, 0, 25); err != nil || total != 1 || len(requests) != 1 {
		t.Fatalf("List: %d %v", total, err)
	}
	if requests, total, _ := e.svc.List(t.Context(), e.member, 0, 25); total != 0 || len(requests) != 0 {
		t.Fatal("list leaked another user's requests")
	}
}

func TestDeleteSharedSecretReportsPublicID(t *testing.T) {
	e := newEnv(t)
	identifier := "0a0b0c"
	userID, id := e.requester.ActorID, uuid.New()
	e.store.Put(models.Record{ID: id, Type: "share", UserID: &userID, OrgID: &e.org, Identifier: &identifier, AccessType: models.AccessAnyone})
	deleted, err := e.svc.Delete(t.Context(), e.requester, id.String())
	if err != nil || deleted.PublicID != "CgsM" {
		t.Fatalf("Delete share: %+v %v", deleted, err)
	}
}
