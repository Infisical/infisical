package service_test

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
	"github.com/infisical/api/internal/domain/secretscanning/datasource/service"
	datasourcetest "github.com/infisical/api/internal/domain/secretscanning/datasource/testing"
)

// seedScanned gives a data source two resources, each with a completed scan and one unresolved finding.
func (f *fixture) seedScanned(t *testing.T, ds uuid.UUID) (uuid.UUID, uuid.UUID) {
	t.Helper()
	ctx := t.Context()
	now := time.Now()
	a, _ := f.store.Resource(ctx, ds, "repo-a")
	b, _ := f.store.Resource(ctx, ds, "repo-b")
	for _, r := range []uuid.UUID{a, b} {
		scan, _ := f.store.Scan(ctx, datasourcetest.ScanSeed{ResourceID: r, Status: "completed", CreatedAt: now, StartedAt: &now})
		_ = f.store.Finding(ctx, datasourcetest.FindingSeed{ResourceID: r, ScanID: scan, Status: "unresolved", LocatedIn: []uuid.UUID{r}})
	}
	return a, b
}

func (f *fixture) resourceCount(t *testing.T, ds uuid.UUID) int {
	t.Helper()
	got, _ := f.store.CountResources(t.Context(), []uuid.UUID{ds})
	return got[ds]
}

func (f *fixture) seedGitLab(t *testing.T, credentials bool) uuid.UUID {
	t.Helper()
	ctx := t.Context()
	conn, _ := f.store.Connection(ctx, f.project, "gitlab", "gl")
	id, _ := f.store.DataSource(ctx, datasourcetest.DataSourceSeed{ProjectID: f.project, ConnectionID: &conn, Name: "gl", Type: models.TypeGitLab, Config: `{}`, HasCredentials: credentials})
	return id
}

func TestDelete(t *testing.T) {
	t.Run("deletes the data source with its resources and alerts and returns it", func(t *testing.T) {
		f := newFixture(t)
		id := f.seedGitHub(t, "gh")
		f.seedScanned(t, id)
		ds, err := f.svc.Delete(t.Context(), f.actor, models.TypeGitHub, id)
		if err != nil || ds.ID != id || f.action != service.ActionDelete {
			t.Fatalf("Delete = %+v, %v", ds, err)
		}
		if got, _ := f.store.FindByID(t.Context(), id); got != nil || f.resourceCount(t, id) != 0 {
			t.Fatalf("data source or resources left behind")
		}
		if len(f.reaped) != 1 || f.reaped[0] != id {
			t.Fatalf("reaped alerts = %v", f.reaped)
		}
	})

	t.Run("a held lock is a conflict and changes nothing", func(t *testing.T) {
		f := newFixture(t)
		id := f.seedGitHub(t, "gh")
		f.locked = true
		_, err := f.svc.Delete(t.Context(), f.actor, models.TypeGitHub, id)
		if status(err) != http.StatusConflict || errMessage(err) != "This data source is being changed by another request. Wait a moment and try again." || f.checked != 0 {
			t.Fatalf("err = %v", err)
		}
		if got, _ := f.store.FindByID(t.Context(), id); got == nil {
			t.Fatal("data source deleted")
		}
	})

	for name, setup := range map[string]func(f *fixture){
		"without the plan":          func(f *fixture) { f.plan = false },
		"without delete permission": func(f *fixture) { f.denied = true },
	} {
		t.Run("refuses "+name+" and changes nothing", func(t *testing.T) {
			f := newFixture(t)
			id := f.seedGitHub(t, "gh")
			f.seedScanned(t, id)
			setup(f)
			if _, err := f.svc.Delete(t.Context(), f.actor, models.TypeGitHub, id); err == nil {
				t.Fatal("Delete succeeded")
			}
			if got, _ := f.store.FindByID(t.Context(), id); got == nil || f.resourceCount(t, id) != 2 || len(f.reaped) != 0 {
				t.Fatal("state changed")
			}
		})
	}

	t.Run("plan message names the delete", func(t *testing.T) {
		f := newFixture(t)
		f.plan = false
		_, err := f.svc.Delete(t.Context(), f.actor, models.TypeGitHub, uuid.New())
		if errMessage(err) != "Failed to delete Secret Scanning Data Source due to plan restriction. Upgrade plan to enable Secret Scanning." {
			t.Fatalf("err = %v", err)
		}
	})

	t.Run("a failed alert reap rolls the delete back", func(t *testing.T) {
		f := newFixture(t)
		id := f.seedGitHub(t, "gh")
		f.seedScanned(t, id)
		f.reapErr = errors.New("boom")
		if _, err := f.svc.Delete(t.Context(), f.actor, models.TypeGitHub, id); err == nil {
			t.Fatal("Delete succeeded")
		}
		if got, _ := f.store.FindByID(t.Context(), id); got == nil || f.resourceCount(t, id) != 2 {
			t.Fatal("delete not rolled back")
		}
	})

	t.Run("a provider webhook to tear down is not implemented and changes nothing", func(t *testing.T) {
		f := newFixture(t)
		id := f.seedGitLab(t, true)
		_, err := f.svc.Delete(t.Context(), f.actor, models.TypeGitLab, id)
		if status(err) != http.StatusNotImplemented {
			t.Fatalf("err = %v", err)
		}
		if got, _ := f.store.FindByID(t.Context(), id); got == nil {
			t.Fatal("data source deleted")
		}
	})

	t.Run("a GitLab data source without webhook credentials deletes", func(t *testing.T) {
		f := newFixture(t)
		id := f.seedGitLab(t, false)
		if _, err := f.svc.Delete(t.Context(), f.actor, models.TypeGitLab, id); err != nil {
			t.Fatal(err)
		}
	})
}

func TestRemoveResource(t *testing.T) {
	t.Run("removes the resource, its scans and the findings only it had", func(t *testing.T) {
		f := newFixture(t)
		id := f.seedGitHub(t, "gh")
		a, _ := f.seedScanned(t, id)
		f.plan = false // removal has no plan check
		removed, err := f.svc.RemoveResource(t.Context(), f.actor, models.TypeGitHub, id, a)
		if err != nil || removed.Resource.ID != a || removed.DataSourceName != "gh" || removed.ProjectID != f.project || f.action != service.ActionEdit {
			t.Fatalf("RemoveResource = %+v, %v", removed, err)
		}
		counts, _ := f.store.CountUnresolvedFindings(t.Context(), []uuid.UUID{id})
		if f.resourceCount(t, id) != 1 || counts[id] != 1 {
			t.Fatalf("resources = %d, unresolved = %d", f.resourceCount(t, id), counts[id])
		}
	})

	t.Run("a resource of another data source is not found and nothing changes", func(t *testing.T) {
		f := newFixture(t)
		id := f.seedGitHub(t, "gh")
		other := f.seedGitHub(t, "other")
		a, _ := f.seedScanned(t, other)
		_, err := f.svc.RemoveResource(t.Context(), f.actor, models.TypeGitHub, id, a)
		want := `Could not find Secret Scanning Resource with ID "` + a.String() + `" for Data Source with ID "` + id.String() + `"`
		if status(err) != http.StatusNotFound || errMessage(err) != want {
			t.Fatalf("err = %v", err)
		}
		if f.resourceCount(t, other) != 2 {
			t.Fatal("state changed")
		}
	})

	t.Run("without edit permission nothing changes", func(t *testing.T) {
		f := newFixture(t)
		id := f.seedGitHub(t, "gh")
		a, _ := f.seedScanned(t, id)
		f.denied = true
		if _, err := f.svc.RemoveResource(t.Context(), f.actor, models.TypeGitHub, id, a); status(err) != http.StatusForbidden {
			t.Fatalf("err = %v", err)
		}
		if f.resourceCount(t, id) != 2 {
			t.Fatal("state changed")
		}
	})

	t.Run("a GitLab webhook to update is not implemented and changes nothing", func(t *testing.T) {
		f := newFixture(t)
		id := f.seedGitLab(t, false)
		a, _ := f.seedScanned(t, id)
		if _, err := f.svc.RemoveResource(t.Context(), f.actor, models.TypeGitLab, id, a); status(err) != http.StatusNotImplemented {
			t.Fatalf("err = %v", err)
		}
		if f.resourceCount(t, id) != 2 {
			t.Fatal("state changed")
		}
	})
}
