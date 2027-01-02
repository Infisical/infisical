package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkialert/models"
	"github.com/infisical/api/internal/domain/certificates/pkialert/service"
	pkialerttest "github.com/infisical/api/internal/domain/certificates/pkialert/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type check struct {
	projectID     string
	applicationID *uuid.UUID
	action        service.Action
}

type fakePermission struct {
	deny   bool
	checks []check
}

func (p *fakePermission) result() error {
	if p.deny {
		return errutil.Forbidden("denied").WithName("PermissionDenied")
	}
	return nil
}

func (p *fakePermission) AssertProject(_ context.Context, _ *auth.Identity, projectID string, action service.Action) error {
	p.checks = append(p.checks, check{projectID: projectID, action: action})
	return p.result()
}

func (p *fakePermission) AssertApplication(_ context.Context, _ *auth.Identity, projectID string, app uuid.UUID, action service.Action) error {
	p.checks = append(p.checks, check{projectID: projectID, applicationID: &app, action: action})
	return p.result()
}

type openVault struct{}

func (openVault) Open(_ context.Context, _ string, sealed []byte) ([]byte, error) { return sealed, nil }

type fakeProjects struct{ org *uuid.UUID }

func (p fakeProjects) OrgID(context.Context, string) (*uuid.UUID, error) { return p.org, nil }
func (p fakeProjects) ApplicationName(context.Context, uuid.UUID) (*string, error) {
	name := "payments"
	return &name, nil
}

type fakeWebhooks struct {
	err  error
	sent []service.WebhookDelivery
}

func (w *fakeWebhooks) Send(_ context.Context, d service.WebhookDelivery) error {
	w.sent = append(w.sent, d)
	return w.err
}

type env struct {
	store    *pkialerttest.FakeStore
	perm     *fakePermission
	webhooks *fakeWebhooks
	svc      *service.Service
	actor    *auth.Identity
}

func newEnv() *env {
	org := uuid.New()
	e := &env{store: pkialerttest.NewFakeStore(), perm: &fakePermission{}, webhooks: &fakeWebhooks{}, actor: &auth.Identity{}}
	e.svc = service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: e.store, Permission: e.perm, Vault: openVault{}, Projects: fakeProjects{org: &org}, Webhooks: e.webhooks,
	})
	return e
}

func (e *env) seed(t *testing.T, app *uuid.UUID) models.Record {
	rec := pkialerttest.NewAlert("proj", "expiring", models.EventExpiration, time.Now())
	rec.ApplicationID = app
	rec.Channels[0].SealedConfig = []byte(`{"recipients":["sealed@example.com"]}`)
	e.store.AddAlert(t, rec)
	return rec
}

func status(err error) int {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Status
	}
	return 0
}

func TestGet_NotFoundBeforePermission(t *testing.T) {
	e := newEnv()
	e.perm.deny = true
	_, err := e.svc.Get(t.Context(), e.actor, uuid.New(), nil)
	if status(err) != http.StatusNotFound || len(e.perm.checks) != 0 {
		t.Fatalf("err=%v checks=%d", err, len(e.perm.checks))
	}
}

func TestGet_ChecksReadAndOpensSealedConfig(t *testing.T) {
	e := newEnv()
	rec := e.seed(t, nil)
	v, err := e.svc.Get(t.Context(), e.actor, rec.ID, nil)
	if err != nil {
		t.Fatal(err)
	}
	if string(v.Channels[0].Config) != `{"recipients":["sealed@example.com"]}` {
		t.Fatalf("config=%s", v.Channels[0].Config)
	}
	if len(e.perm.checks) != 1 || e.perm.checks[0].action != service.ActionRead || e.perm.checks[0].projectID != "proj" {
		t.Fatalf("checks=%+v", e.perm.checks)
	}
}

func TestGet_ApplicationAlertUsesApplicationPermission(t *testing.T) {
	e := newEnv()
	app := uuid.New()
	rec := e.seed(t, &app)
	if _, err := e.svc.Get(t.Context(), e.actor, rec.ID, &app); err != nil {
		t.Fatal(err)
	}
	if c := e.perm.checks[0]; c.applicationID == nil || *c.applicationID != app {
		t.Fatalf("check=%+v", c)
	}
}

func TestDelete(t *testing.T) {
	t.Run("forbidden leaves the alert", func(t *testing.T) {
		e := newEnv()
		rec := e.seed(t, nil)
		e.perm.deny = true
		_, err := e.svc.Delete(t.Context(), e.actor, rec.ID, nil)
		if status(err) != http.StatusForbidden || e.store.Len() != 1 {
			t.Fatalf("err=%v len=%d", err, e.store.Len())
		}
		if e.perm.checks[0].action != service.ActionDelete {
			t.Fatalf("action=%s", e.perm.checks[0].action)
		}
	})
	t.Run("other application scope is not found and leaves the alert", func(t *testing.T) {
		e := newEnv()
		app := uuid.New()
		rec := e.seed(t, &app)
		other := uuid.New()
		_, err := e.svc.Delete(t.Context(), e.actor, rec.ID, &other)
		if status(err) != http.StatusNotFound || e.store.Len() != 1 || len(e.perm.checks) != 0 {
			t.Fatalf("err=%v len=%d", err, e.store.Len())
		}
	})
	t.Run("project alert is not found under an application scope", func(t *testing.T) {
		e := newEnv()
		rec := e.seed(t, nil)
		app := uuid.New()
		_, err := e.svc.Delete(t.Context(), e.actor, rec.ID, &app)
		if status(err) != http.StatusNotFound || e.store.Len() != 1 {
			t.Fatalf("err=%v", err)
		}
	})
	t.Run("deletes and returns the alert", func(t *testing.T) {
		e := newEnv()
		rec := e.seed(t, nil)
		v, err := e.svc.Delete(t.Context(), e.actor, rec.ID, nil)
		if err != nil || v.Alert.ID() != rec.ID || e.store.Len() != 0 {
			t.Fatalf("err=%v len=%d", err, e.store.Len())
		}
	})
}

func TestList_ChecksReadOnProject(t *testing.T) {
	e := newEnv()
	e.seed(t, nil)
	views, total, err := e.svc.List(t.Context(), e.actor, service.ListInput{ProjectID: "proj", Limit: 20})
	if err != nil || total != 1 || len(views) != 1 {
		t.Fatalf("err=%v total=%d", err, total)
	}
	e.perm.deny = true
	if _, _, err := e.svc.List(t.Context(), e.actor, service.ListInput{ProjectID: "proj", Limit: 20}); status(err) != http.StatusForbidden {
		t.Fatalf("err=%v", err)
	}
}

func TestPreview_AppliesAlertBeforeWindow(t *testing.T) {
	e := newEnv()
	e.store.AddCertificate(t, pkialerttest.NewCertificate("proj", "soon.example.com", 24*time.Hour))
	e.store.AddCertificate(t, pkialerttest.NewCertificate("proj", "later.example.com", 60*24*time.Hour))
	before := "30d"
	certs, total, err := e.svc.Preview(t.Context(), e.actor, service.PreviewInput{ProjectID: "proj", AlertBefore: &before, Limit: 20})
	if err != nil || total != 1 || certs[0].CommonName != "soon.example.com" {
		t.Fatalf("err=%v total=%d", err, total)
	}
	if e.perm.checks[0].action != service.ActionRead {
		t.Fatalf("action=%s", e.perm.checks[0].action)
	}
}

func TestTestWebhook(t *testing.T) {
	t.Run("forbidden sends nothing", func(t *testing.T) {
		e := newEnv()
		e.perm.deny = true
		_, err := e.svc.TestWebhook(t.Context(), e.actor, service.TestWebhookInput{ProjectID: "proj", URL: "https://example.com"})
		if status(err) != http.StatusForbidden || len(e.webhooks.sent) != 0 {
			t.Fatalf("err=%v sent=%d", err, len(e.webhooks.sent))
		}
	})
	t.Run("success has no error", func(t *testing.T) {
		e := newEnv()
		msg, err := e.svc.TestWebhook(t.Context(), e.actor, service.TestWebhookInput{ProjectID: "proj", URL: "https://example.com"})
		if err != nil || msg != nil || len(e.webhooks.sent) != 1 {
			t.Fatalf("err=%v msg=%v", err, msg)
		}
		if p := e.webhooks.sent[0].Payload; p.Type != "com.infisical.pki.certificate.test" || p.Data.Alert.Name != "Test Alert" {
			t.Fatalf("payload=%+v", p)
		}
	})
	t.Run("failure is reported in the body", func(t *testing.T) {
		e := newEnv()
		e.webhooks.err = &service.DeliveryError{Message: "Request failed with status code 404"}
		msg, err := e.svc.TestWebhook(t.Context(), e.actor, service.TestWebhookInput{ProjectID: "proj", URL: "https://example.com"})
		if err != nil || msg == nil || *msg != "Request failed with status code 404" {
			t.Fatalf("err=%v msg=%v", err, msg)
		}
	})
}
