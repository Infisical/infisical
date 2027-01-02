package service_test

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectenv/models"
	"github.com/infisical/api/internal/domain/platform/projectenv/service"
	"github.com/infisical/api/internal/domain/platform/projectenv/store"
	projectenvtest "github.com/infisical/api/internal/domain/platform/projectenv/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const projectID = "project-1"

var errDenied = errutil.Forbidden("denied")

// world fakes everything around the store: permission, plan, lock and other domains' rows.
type world struct {
	denied       map[service.Action]bool
	limit        *int
	lockBusy     bool
	markerSet    bool
	rootFolders  []uuid.UUID
	policyType   string
	invalidated  int
	lockReleases int
}

func (w *world) AssertEnvironments(_ context.Context, _ *auth.Identity, _ string, action service.Action) error {
	if w.denied[action] {
		return errDenied
	}
	return nil
}

func (w *world) Limits(context.Context, uuid.UUID) (service.PlanLimits, error) {
	return service.PlanLimits{Environments: w.limit}, nil
}

func (w *world) Acquire(context.Context, string) (func(context.Context), bool) {
	return func(context.Context) { w.lockReleases++ }, !w.lockBusy
}
func (w *world) WaitForMarker(context.Context, string, bool) error { return nil }
func (w *world) SetMarker(context.Context, string) error           { w.markerSet = true; return nil }
func (w *world) ClearMarker(context.Context, string) error         { w.markerSet = false; return nil }

func (w *world) CreateRoot(_ context.Context, envID uuid.UUID) error {
	w.rootFolders = append(w.rootFolders, envID)
	return nil
}

func (w *world) PolicyTypeInEnvironment(context.Context, uuid.UUID) (string, bool, error) {
	return w.policyType, w.policyType != "", nil
}

func (w *world) WebhooksInEnvironment(context.Context, uuid.UUID) (int, error)  { return 0, nil }
func (w *world) WebhooksInProject(context.Context, string) (int, error)         { return 0, nil }
func (w *world) RotationsInEnvironment(context.Context, uuid.UUID) (int, error) { return 0, nil }
func (w *world) RotationsInProject(context.Context, string) (int, error)        { return 0, nil }
func (w *world) ImportsPastLimit(context.Context, uuid.UUID, int) (int, bool, error) {
	return 0, false, nil
}
func (w *world) Invalidate(context.Context, string) error { w.invalidated++; return nil }

type fixture struct {
	svc   *service.Service
	store *projectenvtest.FakeStore
	world *world
	actor *auth.Identity
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	fake, w := projectenvtest.NewFakeStore(), &world{denied: map[service.Action]bool{}}
	stores := service.Stores{Environments: fake, Folders: w, Approvals: w, Usage: w, FolderGrants: w}
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: fake, Tx: pgtx.NewInMemoryRunner(stores, fake.Snapshot), Permission: w, Plans: w, Locks: w,
	})
	return &fixture{svc: svc, store: fake, world: w, actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}}
}

func (f *fixture) create(t *testing.T, slug string) *models.Environment {
	t.Helper()
	env, err := f.svc.Create(t.Context(), f.actor, service.CreateInput{ProjectID: projectID, Name: slug, Slug: slug})
	if err != nil {
		t.Fatalf("Create(%s): %v", slug, err)
	}
	return env
}

// order is the project's slugs by position, deleted ones included.
func (f *fixture) order() []string {
	var slugs []string
	for _, rec := range f.store.All(projectID) {
		slugs = append(slugs, rec.Slug)
	}
	return slugs
}

// assertRefused checks the refusal and that no environment changed.
func (f *fixture) assertRefused(t *testing.T, before []models.Record, err error, status int, message string) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Status != status || apiErr.Message != message {
		t.Fatalf("want %d %q, got %v", status, message, err)
	}
	if !reflect.DeepEqual(before, f.store.All(projectID)) {
		t.Fatal("a refused operation changed the environments")
	}
}

func intPtr(v int) *int { return &v }

func TestCreate(t *testing.T) {
	ctx := t.Context()

	t.Run("adds at the end with a root folder", func(t *testing.T) {
		f := newFixture(t)
		dev, prod := f.create(t, "dev"), f.create(t, "prod")
		if dev.Position() != 1 || prod.Position() != 2 || len(f.world.rootFolders) != 2 || !f.world.markerSet || f.world.lockReleases != 2 {
			t.Fatalf("positions %d %d, world %+v", dev.Position(), prod.Position(), f.world)
		}
	})

	t.Run("makes room at a taken position", func(t *testing.T) {
		f := newFixture(t)
		f.create(t, "dev")
		f.create(t, "prod")
		_, err := f.svc.Create(ctx, f.actor, service.CreateInput{ProjectID: projectID, Name: "staging", Slug: "staging", Position: intPtr(2)})
		if err != nil || !reflect.DeepEqual(f.order(), []string{"dev", "staging", "prod"}) {
			t.Fatalf("order %v, err %v", f.order(), err)
		}
	})

	t.Run("refusals change nothing", func(t *testing.T) {
		f := newFixture(t)
		dev := f.create(t, "dev")
		before := f.store.All(projectID)
		in := service.CreateInput{ProjectID: projectID, Name: "dev", Slug: "dev"}

		_, err := f.svc.Create(ctx, f.actor, in)
		f.assertRefused(t, before, err, http.StatusBadRequest, "Environment with slug already exists")

		f.world.limit = intPtr(1)
		_, err = f.svc.Create(ctx, f.actor, service.CreateInput{ProjectID: projectID, Name: "prod", Slug: "prod"})
		f.assertRefused(t, before, err, http.StatusBadRequest, "Failed to create environment due to environment limit reached. Upgrade plan to create more environments.")
		f.world.limit = nil

		f.world.denied[service.ActionCreate] = true
		if _, err := f.svc.Create(ctx, f.actor, in); !errors.Is(err, errDenied) {
			t.Fatalf("want the permission refusal, got %v", err)
		}
		f.world.denied[service.ActionCreate] = false

		if _, err := f.svc.Delete(ctx, f.actor, service.DeleteInput{ProjectID: projectID, ID: dev.ID()}); err != nil {
			t.Fatal(err)
		}
		before = f.store.All(projectID)
		_, err = f.svc.Create(ctx, f.actor, in)
		f.assertRefused(t, before, err, http.StatusBadRequest,
			"Environment slug 'dev' is held by a pending-deletion environment. Permanently delete that environment first, then retry.")
	})
}

func TestUpdate(t *testing.T) {
	ctx := t.Context()
	f := newFixture(t)
	dev, _, prod := f.create(t, "dev"), f.create(t, "staging"), f.create(t, "prod")

	name := "Development"
	updated, old, err := f.svc.Update(ctx, f.actor, service.UpdateInput{ProjectID: projectID, ID: dev.ID(), Name: &name, Position: intPtr(3)})
	if err != nil || updated.Name() != name || old.Name() != "dev" || old.Position() != 1 || updated.Position() != 3 {
		t.Fatalf("Update: %+v %+v %v", updated, old, err)
	}
	if !reflect.DeepEqual(f.order(), []string{"staging", "prod", "dev"}) || f.world.invalidated != 1 {
		t.Fatalf("order %v, invalidated %d", f.order(), f.world.invalidated)
	}

	before := f.store.All(projectID)
	taken := "staging"
	_, _, err = f.svc.Update(ctx, f.actor, service.UpdateInput{ProjectID: projectID, ID: prod.ID(), Slug: &taken})
	f.assertRefused(t, before, err, http.StatusBadRequest, "Environment with slug already exists")

	missing := uuid.New()
	_, _, err = f.svc.Update(ctx, f.actor, service.UpdateInput{ProjectID: projectID, ID: missing, Name: &name})
	f.assertRefused(t, before, err, http.StatusNotFound, "Environment with id '"+missing.String()+"' in project with ID 'project-1' not found")

	f.world.limit = intPtr(2)
	_, _, err = f.svc.Update(ctx, f.actor, service.UpdateInput{ProjectID: projectID, ID: prod.ID(), Name: &name})
	f.assertRefused(t, before, err, http.StatusBadRequest,
		"Failed to update environment due to environment limit exceeded. To update an environment, please upgrade your plan or remove unused environments.")
}

func TestDeleteAndRestore(t *testing.T) {
	ctx := t.Context()

	t.Run("a deleted environment goes to the end and comes back there", func(t *testing.T) {
		f := newFixture(t)
		dev := f.create(t, "dev")
		f.create(t, "staging")
		f.create(t, "prod")

		deleted, err := f.svc.Delete(ctx, f.actor, service.DeleteInput{ProjectID: projectID, ID: dev.ID()})
		if err != nil || !deleted.IsDeleted() || *deleted.Record().DeletedByUserID != f.actor.ActorID {
			t.Fatalf("Delete: %+v %v", deleted, err)
		}
		if grace := deleted.Record().DeleteAfter.Sub(*deleted.Record().SoftDeletedAt); grace != 14*24*time.Hour {
			t.Fatalf("grace period = %v", grace)
		}
		if !reflect.DeepEqual(f.order(), []string{"staging", "prod", "dev"}) {
			t.Fatalf("order %v", f.order())
		}
		if _, err := f.svc.GetByID(ctx, f.actor, dev.ID()); err == nil {
			t.Fatal("a deleted environment is still readable")
		}

		restored, err := f.svc.Restore(ctx, f.actor, projectID, dev.ID())
		if err != nil || restored.IsDeleted() || restored.Position() != 4 || f.world.markerSet {
			t.Fatalf("Restore: %+v %v markerSet=%v", restored, err, f.world.markerSet)
		}
	})

	t.Run("hard delete removes the row and closes the gap", func(t *testing.T) {
		f := newFixture(t)
		dev := f.create(t, "dev")
		f.create(t, "prod")
		if _, err := f.svc.Delete(ctx, f.actor, service.DeleteInput{ProjectID: projectID, ID: dev.ID(), HardDelete: true}); err != nil {
			t.Fatal(err)
		}
		all := f.store.All(projectID)
		if len(all) != 1 || all[0].Slug != "prod" || all[0].Position != 1 {
			t.Fatalf("environments: %+v", all)
		}
	})

	t.Run("refusals change nothing", func(t *testing.T) {
		f := newFixture(t)
		dev := f.create(t, "dev")
		before := f.store.All(projectID)

		f.world.policyType = "secret-access"
		_, err := f.svc.Delete(ctx, f.actor, service.DeleteInput{ProjectID: projectID, ID: dev.ID()})
		f.assertRefused(t, before, err, http.StatusBadRequest, "Environment is in use by a secret access approval policy")
		f.world.policyType = "secret-change"
		_, err = f.svc.Delete(ctx, f.actor, service.DeleteInput{ProjectID: projectID, ID: dev.ID(), HardDelete: true})
		f.assertRefused(t, before, err, http.StatusBadRequest, "Environment is in use by an approval policy")
		f.world.policyType = ""

		missing := uuid.New()
		_, err = f.svc.Delete(ctx, f.actor, service.DeleteInput{ProjectID: projectID, ID: missing})
		f.assertRefused(t, before, err, http.StatusNotFound, "Environment with id '"+missing.String()+"' in project with ID 'project-1' not found")

		_, err = f.svc.Restore(ctx, f.actor, projectID, dev.ID())
		f.assertRefused(t, before, err, http.StatusNotFound, "Soft-deleted environment with id '"+dev.ID().String()+"' in project with ID 'project-1' not found")

		f.world.denied[service.ActionDelete] = true
		if _, err := f.svc.Restore(ctx, f.actor, projectID, dev.ID()); !errors.Is(err, errDenied) {
			t.Fatalf("want the permission refusal, got %v", err)
		}
	})

	t.Run("restore refuses a taken slug, a full plan and an elapsed grace period", func(t *testing.T) {
		f := newFixture(t)
		dev := f.create(t, "dev")
		if _, err := f.svc.Delete(ctx, f.actor, service.DeleteInput{ProjectID: projectID, ID: dev.ID()}); err != nil {
			t.Fatal(err)
		}
		f.create(t, "prod")
		before := f.store.All(projectID)

		f.world.limit = intPtr(1)
		_, err := f.svc.Restore(ctx, f.actor, projectID, dev.ID())
		f.assertRefused(t, before, err, http.StatusBadRequest, "Failed to restore environment due to environment limit reached. Upgrade plan or remove an existing environment.")
		f.world.limit = nil

		past := time.Now().Add(-time.Hour)
		expired, _ := f.store.Insert(ctx, store.NewEnvironment{ProjectID: projectID, Name: "old", Slug: "old", Position: 9})
		if _, err := f.store.SoftDelete(ctx, expired.ID(), projectID, past, past, store.DeletedBy{}, 9); err != nil {
			t.Fatal(err)
		}
		before = f.store.All(projectID)
		_, err = f.svc.Restore(ctx, f.actor, projectID, expired.ID())
		f.assertRefused(t, before, err, http.StatusBadRequest, "Cannot restore environment: its deletion grace period has already elapsed.")
	})
}

func TestGet(t *testing.T) {
	ctx := t.Context()
	f := newFixture(t)
	dev := f.create(t, "dev")

	if env, err := f.svc.GetByID(ctx, f.actor, dev.ID()); err != nil || env.Slug() != "dev" {
		t.Fatalf("GetByID: %+v %v", env, err)
	}
	if env, err := f.svc.GetBySlug(ctx, f.actor, projectID, "dev"); err != nil || env.ID() != dev.ID() {
		t.Fatalf("GetBySlug: %+v %v", env, err)
	}
	before := f.store.All(projectID)
	_, err := f.svc.GetBySlug(ctx, f.actor, projectID, "nope")
	f.assertRefused(t, before, err, http.StatusNotFound, "Environment with slug 'nope' in project with ID 'project-1' not found")

	f.world.denied[service.ActionRead] = true
	// A missing environment is a 404 before the permission check; an existing one is refused.
	missing := uuid.New()
	_, err = f.svc.GetByID(ctx, f.actor, missing)
	f.assertRefused(t, before, err, http.StatusNotFound, "Environment with ID '"+missing.String()+"' not found")
	if _, err := f.svc.GetByID(ctx, f.actor, dev.ID()); !errors.Is(err, errDenied) {
		t.Fatalf("want the permission refusal, got %v", err)
	}
}
