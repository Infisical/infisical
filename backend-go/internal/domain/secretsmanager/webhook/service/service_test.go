package service_test

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/secretsmanager/webhook/models"
	"github.com/infisical/api/internal/domain/secretsmanager/webhook/service"
	webhooktest "github.com/infisical/api/internal/domain/secretsmanager/webhook/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakePermission struct{ denied map[service.Action]bool }

func (p fakePermission) AssertWebhooks(_ context.Context, _ *auth.Identity, _ string, action service.Action) error {
	if p.denied[action] {
		return errutil.Forbidden("You are not allowed to %s on webhooks", action).WithName("PermissionDenied")
	}
	return nil
}

type fakeLimits struct{ limits license.ResourceLimits }

func (l fakeLimits) GetResourceLimits(context.Context, string) license.ResourceLimits {
	return l.limits
}

type reverseCipher struct{}

func (reverseCipher) Encrypt(_ context.Context, _ string, plain []byte) ([]byte, error) {
	return append([]byte("enc:"), plain...), nil
}

func (reverseCipher) Decrypt(_ context.Context, _ string, c []byte) ([]byte, error) {
	return []byte(strings.TrimPrefix(string(c), "enc:")), nil
}

type fakeProjects struct{}

func (fakeProjects) ProjectName(context.Context, string) (string, error) { return "My Project", nil }

type recordingSender struct {
	err     error
	url     string
	body    string
	headers map[string]string
}

func (s *recordingSender) Post(_ context.Context, url string, body []byte, headers map[string]string) error {
	s.url, s.body, s.headers = url, string(body), headers
	return s.err
}

type fixture struct {
	svc     *service.Service
	store   *webhooktest.FakeStore
	sender  *recordingSender
	project string
	perm    *fakePermission
}

func newFixture(t *testing.T, limits license.ResourceLimits) *fixture {
	t.Helper()
	st := webhooktest.NewFakeStore()
	project := uuid.NewString()
	st.AddEnvironment(project, models.Environment{ID: uuid.New(), Slug: "dev", Name: "Development"})
	sender := &recordingSender{}
	perm := &fakePermission{denied: map[service.Action]bool{}}
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: st, Permission: perm, Limits: fakeLimits{limits}, Cipher: reverseCipher{}, Projects: fakeProjects{},
		Sender: sender, Now: func() time.Time { return time.UnixMilli(1700000000000) },
	})
	return &fixture{svc: svc, store: st, sender: sender, project: project, perm: perm}
}

var actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}

func (f *fixture) create(t *testing.T, key string) *models.Webhook {
	t.Helper()
	hook, err := f.svc.Create(t.Context(), actor, service.CreateInput{
		ProjectID: f.project, Environment: "dev", URL: "https://example.com/hook", SecretKey: key,
		SecretPath: "/", Type: models.TypeGeneral,
	})
	if err != nil {
		t.Fatal(err)
	}
	return hook
}

func status(err error) int {
	var apiErr *errutil.Error
	if errors.As(err, &apiErr) {
		return apiErr.Status
	}
	return 0
}

func (f *fixture) count(t *testing.T) int {
	n, _ := f.store.CountByProject(t.Context(), f.project)
	return n
}

func TestCreate_EncryptsURLAndKey(t *testing.T) {
	f := newFixture(t, license.NoResourceLimits())
	hook := f.create(t, "shh")
	rec := hook.Record()
	if string(rec.EncryptedURL) != "enc:https://example.com/hook" || string(rec.EncryptedPassKey) != "enc:shh" || rec.Environment.Slug != "dev" {
		t.Fatalf("unexpected record: %+v", rec)
	}
	got, err := f.svc.Get(t.Context(), actor, hook.ID().String())
	if err != nil || got.URL != "https://example.com/hook" {
		t.Fatalf("Get: %+v %v", got, err)
	}
}

func TestCreate_RejectionsLeaveNoWebhook(t *testing.T) {
	f := newFixture(t, license.NoResourceLimits())
	f.perm.denied[service.ActionCreate] = true
	if _, err := f.svc.Create(t.Context(), actor, service.CreateInput{ProjectID: f.project, Environment: "dev", URL: "https://x"}); status(err) != http.StatusForbidden {
		t.Fatalf("want 403, got %v", err)
	}
	f.perm.denied[service.ActionCreate] = false
	_, err := f.svc.Create(t.Context(), actor, service.CreateInput{ProjectID: f.project, Environment: "prod", URL: "https://x"})
	if status(err) != http.StatusNotFound || !strings.Contains(err.Error(), "Environment with slug 'prod'") {
		t.Fatalf("want env 404, got %v", err)
	}
	if f.count(t) != 0 {
		t.Fatal("rejected create wrote a webhook")
	}
}

func TestUpdate_KeepsFilterWhenOmittedAndDeniedLeavesStateUnchanged(t *testing.T) {
	f := newFixture(t, license.NoResourceLimits())
	hook, err := f.svc.Create(t.Context(), actor, service.CreateInput{
		ProjectID: f.project, Environment: "dev", URL: "https://x", Type: models.TypeGeneral,
		Events: []models.Event{models.EventSecretModified},
	})
	if err != nil {
		t.Fatal(err)
	}
	disabled := true
	updated, err := f.svc.Update(t.Context(), actor, hook.ID().String(), service.UpdateInput{IsDisabled: &disabled})
	if err != nil || !updated.Record().IsDisabled || len(updated.EventsFilter()) != 1 {
		t.Fatalf("Update: %+v %v", updated, err)
	}
	f.perm.denied[service.ActionEdit] = true
	enabled := false
	if _, err := f.svc.Update(t.Context(), actor, hook.ID().String(), service.UpdateInput{IsDisabled: &enabled}); status(err) != http.StatusForbidden {
		t.Fatalf("want 403, got %v", err)
	}
	after, _ := f.store.FindByID(t.Context(), hook.ID())
	if !after.Record().IsDisabled {
		t.Fatal("denied update changed the webhook")
	}
	if _, err := f.svc.Update(t.Context(), actor, uuid.NewString(), service.UpdateInput{IsDisabled: &enabled}); status(err) != http.StatusNotFound {
		t.Fatalf("want 404 for missing webhook, got %v", err)
	}
}

func TestDelete_DeniedKeepsWebhook(t *testing.T) {
	f := newFixture(t, license.NoResourceLimits())
	hook := f.create(t, "")
	f.perm.denied[service.ActionDelete] = true
	if _, err := f.svc.Delete(t.Context(), actor, hook.ID().String()); status(err) != http.StatusForbidden {
		t.Fatalf("want 403, got %v", err)
	}
	if f.count(t) != 1 {
		t.Fatal("denied delete removed the webhook")
	}
	f.perm.denied[service.ActionDelete] = false
	if _, err := f.svc.Delete(t.Context(), actor, hook.ID().String()); err != nil || f.count(t) != 0 {
		t.Fatalf("Delete: %v", err)
	}
}

func TestGet_HidesUnreadableWebhookBehind404(t *testing.T) {
	f := newFixture(t, license.NoResourceLimits())
	hook := f.create(t, "")
	f.perm.denied[service.ActionRead] = true
	_, err := f.svc.Get(t.Context(), actor, hook.ID().String())
	if status(err) != http.StatusNotFound || err.Error() == "" || !strings.Contains(err.Error(), "Webhook with ID") {
		t.Fatalf("want 404, got %v", err)
	}
	if _, err := f.svc.List(t.Context(), actor, service.ListInput{ProjectID: f.project}); status(err) != http.StatusForbidden {
		t.Fatalf("list want 403, got %v", err)
	}
}

func TestTest_SignsPayloadAndRecordsOutcome(t *testing.T) {
	f := newFixture(t, license.NoResourceLimits())
	hook := f.create(t, "secret")
	tested, err := f.svc.Test(t.Context(), actor, hook.ID().String())
	if err != nil {
		t.Fatal(err)
	}
	if *tested.Record().LastStatus != "success" || f.sender.url != "https://example.com/hook" {
		t.Fatalf("unexpected: %+v %s", tested.Record(), f.sender.url)
	}
	if !strings.HasPrefix(f.sender.body, `{"event":"test","project":{"workspaceId":"`) || !strings.HasSuffix(f.sender.body, `,"timestamp":1700000000000}`) {
		t.Fatalf("unexpected body: %s", f.sender.body)
	}
	if !strings.HasPrefix(f.sender.headers["x-infisical-signature"], "t=1700000000000;") {
		t.Fatalf("unexpected signature: %v", f.sender.headers)
	}

	f.sender.err = errors.New("Request failed with status code 500")
	tested, err = f.svc.Test(t.Context(), actor, hook.ID().String())
	if err != nil {
		t.Fatal(err)
	}
	if r := tested.Record(); *r.LastStatus != "failed" || *r.LastRunErrorMessage != "Request failed with status code 500" {
		t.Fatalf("unexpected: %+v", r)
	}
}

func TestTest_DeniedDoesNotDeliver(t *testing.T) {
	f := newFixture(t, license.NoResourceLimits())
	hook := f.create(t, "")
	f.perm.denied[service.ActionRead] = true
	if _, err := f.svc.Test(t.Context(), actor, hook.ID().String()); status(err) != http.StatusForbidden {
		t.Fatalf("want 403, got %v", err)
	}
	after, _ := f.store.FindByID(t.Context(), hook.ID())
	if f.sender.url != "" || after.Record().LastStatus != nil {
		t.Fatal("denied test delivered or recorded")
	}
}
