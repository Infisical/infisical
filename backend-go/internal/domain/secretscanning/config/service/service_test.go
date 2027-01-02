package service_test

import (
	"context"
	"errors"
	"log/slog"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/config/service"
	configtest "github.com/infisical/api/internal/domain/secretscanning/config/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type fixture struct {
	svc     *service.Service
	store   *configtest.FakeStore
	actor   *auth.Identity
	project string
	denied  map[service.Action]bool
	plan    bool
	invalid bool
}

type permission struct{ f *fixture }

func (p permission) AssertConfigs(_ context.Context, _ *auth.Identity, _ string, action service.Action) error {
	if p.f.denied[action] {
		return errutil.Forbidden("denied")
	}
	return nil
}

type plan struct{ f *fixture }

func (p plan) HasSecretScanning(context.Context, string) bool { return p.f.plan }

type projects struct{ f *fixture }

func (p projects) RequestProjectID(_ context.Context, _ *auth.Identity, explicit, _ string) (string, error) {
	if explicit != "" && explicit != p.f.project {
		return "", errutil.NotFound("Secret Scanning project with ID '%s' not found in this organization", explicit)
	}
	return p.f.project, nil
}

type validator struct{ f *fixture }

func (v validator) ValidateConfig(context.Context, string) error {
	if v.f.invalid {
		return errors.New("bad toml")
	}
	return nil
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{
		store: configtest.NewFakeStore(), actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()},
		project: uuid.NewString(), denied: map[service.Action]bool{}, plan: true,
	}
	f.svc = service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: f.store, Permission: permission{f}, Plan: plan{f}, Projects: projects{f}, Validator: validator{f},
	})
	return f
}

func status(err error) int {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Status
	}
	return 0
}

func ptr(s string) *string { return &s }

func TestGetWithoutConfigReturnsNil(t *testing.T) {
	f := newFixture(t)
	projectID, config, err := f.svc.Get(t.Context(), f.actor, service.ProjectRef{})
	if err != nil || projectID != f.project || config != nil {
		t.Fatalf("Get = %q %+v %v", projectID, config, err)
	}
}

func TestUpsertThenGet(t *testing.T) {
	f := newFixture(t)
	saved, err := f.svc.Upsert(t.Context(), f.actor, service.ProjectRef{Explicit: f.project}, ptr("[allowlist]"))
	if err != nil || *saved.Content != "[allowlist]" {
		t.Fatalf("Upsert = %+v %v", saved, err)
	}
	_, config, err := f.svc.Get(t.Context(), f.actor, service.ProjectRef{})
	if err != nil || config == nil || *config.Content != "[allowlist]" {
		t.Fatalf("Get = %+v %v", config, err)
	}
	cleared, err := f.svc.Upsert(t.Context(), f.actor, service.ProjectRef{}, nil)
	if err != nil || cleared.Content != nil {
		t.Fatalf("clearing Upsert = %+v %v", cleared, err)
	}
}

func TestRejectionsLeaveTheConfigUnchanged(t *testing.T) {
	cases := []struct {
		name   string
		setup  func(f *fixture)
		ref    service.ProjectRef
		status int
	}{
		{name: "no plan", setup: func(f *fixture) { f.plan = false }, status: 400},
		{name: "no update permission", setup: func(f *fixture) { f.denied[service.ActionUpdate] = true }, status: 403},
		{name: "invalid config", setup: func(f *fixture) { f.invalid = true }, status: 400},
		{name: "project of another org", setup: func(*fixture) {}, ref: service.ProjectRef{Explicit: uuid.NewString()}, status: 404},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			if _, err := f.svc.Upsert(t.Context(), f.actor, service.ProjectRef{}, ptr("original")); err != nil {
				t.Fatal(err)
			}
			tc.setup(f)
			_, err := f.svc.Upsert(t.Context(), f.actor, tc.ref, ptr("changed"))
			if status(err) != tc.status {
				t.Fatalf("err = %v, want %d", err, tc.status)
			}
			stored, _ := f.store.FindByProjectID(t.Context(), f.project)
			if *stored.Content != "original" {
				t.Fatalf("config changed to %q", *stored.Content)
			}
		})
	}
}

func TestGetRequiresReadPermissionAndPlan(t *testing.T) {
	f := newFixture(t)
	f.denied[service.ActionRead] = true
	if _, _, err := f.svc.Get(t.Context(), f.actor, service.ProjectRef{}); status(err) != 403 {
		t.Fatalf("err = %v, want 403", err)
	}
	f.plan = false
	_, _, err := f.svc.Get(t.Context(), f.actor, service.ProjectRef{})
	if status(err) != 400 || err.Error() == "" {
		t.Fatalf("err = %v, want plan restriction", err)
	}
}
