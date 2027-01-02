package service_test

import (
	"errors"
	"log/slog"
	"net/http"
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/domain/platform/projects/service"
	projectstest "github.com/infisical/api/internal/domain/platform/projects/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func newService(t *testing.T) (*service.Service, *projectstest.FakeStore) {
	t.Helper()
	fake := projectstest.NewFakeStore()
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: fake,
		Tx:    pgtx.NewInMemoryRunner(service.Stores{Projects: fake}, fake.Snapshot),
	})
	return svc, fake
}

func assertStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Status != status || apiErr.Message != message {
		t.Fatalf("want %d %q, got %v", status, message, err)
	}
}

func TestInsertProject(t *testing.T) {
	ctx := t.Context()
	orgID := uuid.New()
	in := models.NewInput{OrgID: orgID, Name: "Payments", Slug: "payments", Type: models.TypeSecretManager}

	t.Run("stores a project and counts it", func(t *testing.T) {
		svc, _ := newService(t)
		project, err := svc.InsertProject(ctx, nil, in)
		if err != nil || project.Slug() != "payments" {
			t.Fatalf("InsertProject: %+v %v", project, err)
		}
		if count, err := svc.LockAndCountWorkspaces(ctx, nil, orgID); err != nil || count != 1 {
			t.Fatalf("LockAndCountWorkspaces: %d %v", count, err)
		}
		if found, err := svc.GetProjectBySlug(ctx, orgID, "payments"); err != nil || found.ID() != project.ID() {
			t.Fatalf("GetProjectBySlug: %+v %v", found, err)
		}
	})

	t.Run("refuses a chosen slug a pending-deletion project holds, and stores nothing", func(t *testing.T) {
		svc, fake := newService(t)
		first, err := svc.InsertProject(ctx, nil, in)
		if err != nil {
			t.Fatal(err)
		}
		first.SoftDelete(false, true, models.DeletedBy{Type: "user", ID: uuid.New()}, time.Now())
		if _, err := svc.SoftDeleteProject(ctx, first); err != nil {
			t.Fatal(err)
		}
		before := fake.Records()

		_, err = svc.InsertProject(ctx, nil, in)

		assertStatus(t, err, http.StatusBadRequest,
			"Project slug 'payments' is held by a pending-deletion project. Permanently delete that project first, then retry.")
		if !reflect.DeepEqual(before, fake.Records()) {
			t.Fatal("a refused insert changed the store")
		}
	})

	t.Run("refuses a slug a live project holds, and stores nothing", func(t *testing.T) {
		svc, fake := newService(t)
		if _, err := svc.InsertProject(ctx, nil, in); err != nil {
			t.Fatal(err)
		}
		before := fake.Records()

		_, err := svc.InsertProject(ctx, nil, in)

		assertStatus(t, err, http.StatusBadRequest,
			`A project with the slug "payments" already exists in your organization. Please choose a different name or slug.`)
		if !reflect.DeepEqual(before, fake.Records()) {
			t.Fatal("a refused insert changed the store")
		}
	})
}

func TestGetProjectBySlug_Missing(t *testing.T) {
	svc, _ := newService(t)
	_, err := svc.GetProjectBySlug(t.Context(), uuid.New(), "nope")
	assertStatus(t, err, http.StatusNotFound, "Project with slug nope not found")
}

func TestDeletionWrites(t *testing.T) {
	ctx := t.Context()
	svc, fake := newService(t)
	orgID := uuid.New()
	project, err := svc.InsertProject(ctx, nil, models.NewInput{OrgID: orgID, Name: "Billing", Slug: "billing", Type: models.TypeSecretManager})
	if err != nil {
		t.Fatal(err)
	}

	if restored, err := svc.RestoreProject(ctx, nil, project.ID(), time.Now()); restored != nil || err != nil {
		t.Fatalf("restoring a live project: %+v %v", restored, err)
	}

	project.SoftDelete(false, true, models.DeletedBy{Type: "user", ID: uuid.New()}, time.Now())
	if deleted, err := svc.SoftDeleteProject(ctx, project); err != nil || deleted == nil {
		t.Fatalf("SoftDeleteProject: %+v %v", deleted, err)
	}
	if live, err := svc.FindProject(ctx, project.ID()); live != nil || err != nil {
		t.Fatalf("FindProject after delete: %+v %v", live, err)
	}
	if listed, err := svc.ListDeletedProjects(ctx, orgID, ""); err != nil || len(listed) != 1 {
		t.Fatalf("ListDeletedProjects: %+v %v", listed, err)
	}

	before := fake.Records()
	late := time.Now().Add((models.SoftDeleteGraceDays + 1) * 24 * time.Hour)
	if restored, err := svc.RestoreProject(ctx, nil, project.ID(), late); restored != nil || err != nil {
		t.Fatalf("restoring after the grace period: %+v %v", restored, err)
	}
	if !reflect.DeepEqual(before, fake.Records()) {
		t.Fatal("a refused restore changed the store")
	}

	if restored, err := svc.RestoreProject(ctx, nil, project.ID(), time.Now()); err != nil || restored == nil || restored.DeleteAfter() != nil {
		t.Fatalf("RestoreProject: %+v %v", restored, err)
	}
	if deleted, err := svc.DeleteProject(ctx, nil, project.ID()); err != nil || deleted == nil {
		t.Fatalf("DeleteProject: %+v %v", deleted, err)
	}
	if len(fake.Records()) != 0 {
		t.Fatal("project still stored after DeleteProject")
	}
}
