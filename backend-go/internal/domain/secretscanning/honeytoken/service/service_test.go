package service_test

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/honeytoken/service"
	honeytokentest "github.com/infisical/api/internal/domain/secretscanning/honeytoken/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type check struct {
	projectID string
	action    service.Action
	fields    map[string]any
}

type fixture struct {
	store   *honeytokentest.FakeStore
	svc     *service.Service
	actor   *auth.Identity
	project string
	folder  uuid.UUID
	denied  bool
	plan    bool
	limit   *int
	checks  []check
}

func (f *fixture) AssertHoneyTokens(_ context.Context, _ *auth.Identity, projectID string, action service.Action, fields map[string]any) error {
	f.checks = append(f.checks, check{projectID, action, fields})
	if f.denied {
		return errutil.Forbidden("denied")
	}
	return nil
}

func (f *fixture) HoneyTokenPlan(context.Context, uuid.UUID) (bool, *int) { return f.plan, f.limit }

func newFixture(t *testing.T) *fixture {
	f := &fixture{store: honeytokentest.NewFakeStore(), plan: true, actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}}
	f.project = f.store.Project(f.actor.OrgID)
	_, root, _ := f.store.Environment(t.Context(), f.project, "prod")
	f.folder, _ = f.store.Folder(t.Context(), root, "app")
	f.svc = service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{Store: f.store, Permission: f, Plan: f})
	return f
}

func (f *fixture) token(t *testing.T, seed honeytokentest.HoneyTokenSeed) uuid.UUID {
	t.Helper()
	if seed.ProjectID == "" {
		seed.ProjectID = f.project
	}
	if seed.FolderID == nil {
		seed.FolderID = &f.folder
	}
	id, err := f.store.HoneyToken(t.Context(), seed)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func status(err error) int {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Status
	}
	return 0
}

func TestLimits(t *testing.T) {
	t.Run("counts the organization's tokens and returns the plan cap", func(t *testing.T) {
		f := newFixture(t)
		f.limit = new(5)
		f.token(t, honeytokentest.HoneyTokenSeed{Name: "a"})
		other := f.store.Project(f.actor.OrgID)
		f.token(t, honeytokentest.HoneyTokenSeed{Name: "b", ProjectID: other})
		got, err := f.svc.Limits(t.Context(), f.actor, f.project)
		if err != nil || got.Used != 2 || *got.Limit != 5 {
			t.Fatalf("limits = %+v, %v", got, err)
		}
		if c := f.checks[0]; c.action != service.ActionRead || c.projectID != f.project || c.fields != nil {
			t.Fatalf("check = %+v", c)
		}
	})

	t.Run("checks permission before the plan", func(t *testing.T) {
		f := newFixture(t)
		f.denied, f.plan = true, false
		if _, err := f.svc.Limits(t.Context(), f.actor, f.project); status(err) != http.StatusForbidden {
			t.Fatalf("err = %v", err)
		}
	})

	t.Run("refuses without the plan", func(t *testing.T) {
		f := newFixture(t)
		f.plan = false
		_, err := f.svc.Limits(t.Context(), f.actor, f.project)
		if status(err) != http.StatusBadRequest || err.Error() != "Failed to access honey token limits due to plan restriction. Upgrade plan to use honey tokens." {
			t.Fatalf("err = %v", err)
		}
	})
}

func TestGet(t *testing.T) {
	t.Run("checks read at the token's folder and counts events since the last reset", func(t *testing.T) {
		f := newFixture(t)
		reset := time.Now().Add(-time.Minute)
		id := f.token(t, honeytokentest.HoneyTokenSeed{Name: "a", LastResetAt: &reset})
		_, _ = f.store.Event(t.Context(), id, reset.Add(-time.Minute))
		_, _ = f.store.Event(t.Context(), id, reset.Add(time.Second))
		got, err := f.svc.Get(t.Context(), f.actor, id)
		if err != nil || got.HoneyToken.ID != id || got.OpenEvents != 1 || got.HoneyToken.Environment.Slug != "prod" {
			t.Fatalf("details = %+v, %v", got, err)
		}
		c := f.checks[0]
		if c.action != service.ActionRead || c.projectID != f.project || c.fields["environment"] != "prod" || c.fields["secretPath"] != "/app" {
			t.Fatalf("check = %+v", c)
		}
	})

	t.Run("a missing or folderless token is not found before any permission check", func(t *testing.T) {
		f := newFixture(t)
		folderless, _ := f.store.HoneyToken(t.Context(), honeytokentest.HoneyTokenSeed{ProjectID: f.project, Name: "gone"})
		for _, id := range []uuid.UUID{uuid.New(), folderless} {
			_, err := f.svc.Get(t.Context(), f.actor, id)
			if status(err) != http.StatusNotFound || err.Error() != `Honey token with ID "`+id.String()+`" not found` {
				t.Fatalf("err = %v", err)
			}
		}
		if len(f.checks) != 0 {
			t.Fatal("permission checked")
		}
	})

	t.Run("without permission it is forbidden", func(t *testing.T) {
		f := newFixture(t)
		id := f.token(t, honeytokentest.HoneyTokenSeed{Name: "a"})
		f.denied = true
		if _, err := f.svc.Get(t.Context(), f.actor, id); status(err) != http.StatusForbidden {
			t.Fatalf("err = %v", err)
		}
	})
}

func TestEvents(t *testing.T) {
	f := newFixture(t)
	id := f.token(t, honeytokentest.HoneyTokenSeed{Name: "a"})
	base := time.Now().Add(-time.Hour)
	for i := range 3 {
		_, _ = f.store.Event(t.Context(), id, base.Add(time.Duration(i)*time.Minute))
	}
	page, err := f.svc.Events(t.Context(), f.actor, id, 1, 1)
	if err != nil || len(page.Events) != 1 || page.TotalCount != 3 || !page.Events[0].CreatedAt.Equal(base.Add(time.Minute)) {
		t.Fatalf("page = %+v, %v", page, err)
	}
	f.denied = true
	if _, err := f.svc.Events(t.Context(), f.actor, id, 0, 25); status(err) != http.StatusForbidden {
		t.Fatalf("err = %v", err)
	}
}
