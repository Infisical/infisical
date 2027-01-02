package service_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
	"github.com/infisical/api/internal/domain/secretscanning/datasource/service"
	datasourcetest "github.com/infisical/api/internal/domain/secretscanning/datasource/testing"
)

func (f *fixture) seedGitHub(t *testing.T, name string) uuid.UUID {
	t.Helper()
	ctx := t.Context()
	conn, _ := f.store.Connection(ctx, f.project, "github-radar", "radar")
	id, _ := f.store.DataSource(ctx, datasourcetest.DataSourceSeed{ProjectID: f.project, ConnectionID: &conn, Name: name, Type: models.TypeGitHub, Config: `{}`})
	return id
}

func errMessage(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func TestGet(t *testing.T) {
	t.Run("returns the data source after checking read permission on its project", func(t *testing.T) {
		f := newFixture(t)
		id := f.seedGitHub(t, "gh")
		ds, err := f.svc.Get(t.Context(), f.actor, models.TypeGitHub, id)
		if err != nil || ds.ID != id || f.action != service.ActionRead {
			t.Fatalf("Get = %+v, %v (action %s)", ds, err, f.action)
		}
	})

	t.Run("refuses without the plan before looking the data source up", func(t *testing.T) {
		f := newFixture(t)
		f.plan = false
		_, err := f.svc.Get(t.Context(), f.actor, models.TypeGitHub, uuid.New())
		if status(err) != http.StatusBadRequest || f.checked != 0 {
			t.Fatalf("err = %v, checked = %d", err, f.checked)
		}
	})

	t.Run("a missing data source is a 404 named for the URL's type, before any permission check", func(t *testing.T) {
		f := newFixture(t)
		id := uuid.New()
		_, err := f.svc.Get(t.Context(), f.actor, models.TypeGitLab, id)
		if status(err) != http.StatusNotFound || f.checked != 0 {
			t.Fatalf("err = %v, checked = %d", err, f.checked)
		}
		if want := `Could not find GitLab Data Source with ID "` + id.String() + `"`; errMessage(err) != want {
			t.Fatalf("message = %q", errMessage(err))
		}
	})

	t.Run("permission is checked before the type", func(t *testing.T) {
		f := newFixture(t)
		id := f.seedGitHub(t, "gh")
		f.denied = true
		if _, err := f.svc.Get(t.Context(), f.actor, models.TypeBitbucket, id); status(err) != http.StatusForbidden {
			t.Fatalf("err = %v", err)
		}
	})

	t.Run("a data source of another type is refused", func(t *testing.T) {
		f := newFixture(t)
		id := f.seedGitHub(t, "gh")
		_, err := f.svc.Get(t.Context(), f.actor, models.TypeBitbucket, id)
		if want := `Secret Scanning Data Source with ID "` + id.String() + `" is not configured for Bitbucket`; status(err) != http.StatusBadRequest || errMessage(err) != want {
			t.Fatalf("err = %v", err)
		}
	})
}

func TestGetByName(t *testing.T) {
	f := newFixture(t)
	id := f.seedGitHub(t, "gh")

	projectID, ds, err := f.svc.GetByName(t.Context(), f.actor, service.ProjectRef{}, models.TypeGitHub, "gh")
	if err != nil || ds.ID != id || projectID != f.project {
		t.Fatalf("GetByName = %s %+v %v", projectID, ds, err)
	}

	_, _, err = f.svc.GetByName(t.Context(), f.actor, service.ProjectRef{}, models.TypeGitHub, "nope")
	if status(err) != http.StatusNotFound || errMessage(err) != `Could not find GitHub Data Source with name "nope"` {
		t.Fatalf("missing: %v", err)
	}

	_, _, err = f.svc.GetByName(t.Context(), f.actor, service.ProjectRef{}, models.TypeGitLab, "gh")
	if status(err) != http.StatusBadRequest {
		t.Fatalf("wrong type: %v", err)
	}
}

func TestResourceAndScanLists(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	id := f.seedGitHub(t, "gh")
	r1, _ := f.store.Resource(ctx, id, "repo-a")
	now := time.Now()
	scan, _ := f.store.Scan(ctx, datasourcetest.ScanSeed{ResourceID: r1, Status: "completed", CreatedAt: now, StartedAt: &now})
	_ = f.store.Finding(ctx, datasourcetest.FindingSeed{ResourceID: r1, ScanID: scan, Status: "unresolved", LocatedIn: []uuid.UUID{r1}})

	projectID, resources, err := f.svc.ListResources(ctx, f.actor, models.TypeGitHub, id)
	if err != nil || projectID != f.project || len(resources) != 1 || f.action != service.ActionReadResources {
		t.Fatalf("ListResources = %+v %v", resources, err)
	}
	_, summaries, total, err := f.svc.ListResourceSummaries(ctx, f.actor, models.TypeGitHub, id, models.ResourceFilter{OrderBy: models.ResourceOrderByName, Limit: 100})
	if err != nil || total != 1 || summaries[0].UnresolvedFindings != 1 {
		t.Fatalf("ListResourceSummaries = %+v %d %v", summaries, total, err)
	}
	_, scans, err := f.svc.ListScans(ctx, f.actor, models.TypeGitHub, id)
	if err != nil || len(scans) != 1 || scans[0].ID != scan || f.action != service.ActionReadScans {
		t.Fatalf("ListScans = %+v %v", scans, err)
	}
	_, details, err := f.svc.ListScansWithFindings(ctx, f.actor, models.TypeGitHub, id)
	if err != nil || len(details) != 1 || details[0].UnresolvedFindings != 1 || details[0].ResourceName != "repo-a" {
		t.Fatalf("ListScansWithFindings = %+v %v", details, err)
	}

	f.plan = false
	if _, _, err := f.svc.ListScansWithFindings(ctx, f.actor, models.TypeGitHub, id); errMessage(err) != "Failed to access Secret Scanning Scans due to plan restriction. Upgrade plan to enable Secret Scanning." {
		t.Fatalf("scans plan: %v", err)
	}
	if _, _, err := f.svc.ListScans(ctx, f.actor, models.TypeGitHub, id); errMessage(err) != "Failed to access Secret Scanning Resources due to plan restriction. Upgrade plan to enable Secret Scanning." {
		t.Fatalf("scan list plan: %v", err)
	}
}

func TestListFiltersByType(t *testing.T) {
	f := newFixture(t)
	f.seedGitHub(t, "gh")
	_, got, err := f.svc.List(t.Context(), f.actor, service.ProjectRef{}, models.TypeGitLab)
	if err != nil || len(got) != 0 {
		t.Fatalf("List(gitlab) = %+v %v", got, err)
	}
	_, got, err = f.svc.List(t.Context(), f.actor, service.ProjectRef{}, models.TypeGitHub)
	if err != nil || len(got) != 1 {
		t.Fatalf("List(github) = %+v %v", got, err)
	}
}
