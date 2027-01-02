package testing

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/finding/models"
	"github.com/infisical/api/internal/domain/secretscanning/finding/store"
)

type FindingSeed struct {
	ResourceID     uuid.UUID
	ScanID         uuid.UUID
	Rule           string
	Status         string
	LastDetectedAt time.Time
	Details        json.RawMessage
}

type LocationSeed struct {
	FindingID, ResourceID, ScanID uuid.UUID
	Fingerprint                   string
	CreatedAt                     time.Time
}

// Seeder writes the rows a finding store reads; only the contract uses it.
type Seeder interface {
	DataSource(ctx context.Context, projectID, name, typ string) (uuid.UUID, error)
	Resource(ctx context.Context, dataSourceID uuid.UUID, name string) (uuid.UUID, error)
	Scan(ctx context.Context, resourceID uuid.UUID) (uuid.UUID, error)
	Finding(ctx context.Context, f FindingSeed) (uuid.UUID, error)
	Location(ctx context.Context, l LocationSeed) (uuid.UUID, error)
}

type InTx func(ctx context.Context, work func(context.Context, store.Store) error) error

type world struct {
	project               string
	ds1, ds2              uuid.UUID
	r1, r2, r3            uuid.UUID
	scan1, scan2          uuid.UUID
	a, b, c, other        uuid.UUID
	locA1, locA2a, locA2b uuid.UUID
	base                  time.Time
}

// seedWorld builds one project with: finding A (r1, one location in r1 and two in r2), finding B (resolved, one
// location in r2), finding C (no location, names r3 of data source 2), and finding "other" in another project.
func seedWorld(t *testing.T, seed Seeder, newProject func(*testing.T) string) world {
	t.Helper()
	ctx := t.Context()
	must := func(id uuid.UUID, err error) uuid.UUID {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	w := world{project: newProject(t), base: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
	w.ds1 = must(seed.DataSource(ctx, w.project, "ds-one", "github"))
	w.ds2 = must(seed.DataSource(ctx, w.project, "ds-two", "gitlab"))
	w.r1 = must(seed.Resource(ctx, w.ds1, "repo-a"))
	w.r2 = must(seed.Resource(ctx, w.ds1, "repo-b"))
	w.r3 = must(seed.Resource(ctx, w.ds2, "repo-c"))
	w.scan1 = must(seed.Scan(ctx, w.r1))
	w.scan2 = must(seed.Scan(ctx, w.r2))
	scan3 := must(seed.Scan(ctx, w.r3))
	w.a = must(seed.Finding(ctx, FindingSeed{ResourceID: w.r1, ScanID: w.scan1, Rule: "aws", Status: models.StatusUnresolved,
		LastDetectedAt: w.base.Add(3 * time.Hour), Details: json.RawMessage(`{"author":"zed"}`)}))
	w.b = must(seed.Finding(ctx, FindingSeed{ResourceID: w.r2, ScanID: w.scan2, Rule: "github-pat", Status: models.StatusResolved,
		LastDetectedAt: w.base.Add(2 * time.Hour), Details: json.RawMessage(`{"author":"amy"}`)}))
	w.c = must(seed.Finding(ctx, FindingSeed{ResourceID: w.r3, ScanID: scan3, Rule: "slack", Status: models.StatusUnresolved,
		LastDetectedAt: w.base.Add(1 * time.Hour), Details: json.RawMessage(`{"author":"bob"}`)}))
	w.locA1 = must(seed.Location(ctx, LocationSeed{FindingID: w.a, ResourceID: w.r1, ScanID: w.scan1, Fingerprint: "a1", CreatedAt: w.base}))
	w.locA2a = must(seed.Location(ctx, LocationSeed{FindingID: w.a, ResourceID: w.r2, ScanID: w.scan2, Fingerprint: "a2a", CreatedAt: w.base.Add(time.Minute)}))
	w.locA2b = must(seed.Location(ctx, LocationSeed{FindingID: w.a, ResourceID: w.r2, ScanID: w.scan2, Fingerprint: "a2b", CreatedAt: w.base.Add(2 * time.Minute)}))
	must(seed.Location(ctx, LocationSeed{FindingID: w.b, ResourceID: w.r2, ScanID: w.scan2, Fingerprint: "b", CreatedAt: w.base}))

	otherProject := newProject(t)
	ods := must(seed.DataSource(ctx, otherProject, "other", "github"))
	or := must(seed.Resource(ctx, ods, "other-repo"))
	oscan := must(seed.Scan(ctx, or))
	w.other = must(seed.Finding(ctx, FindingSeed{ResourceID: or, ScanID: oscan, Rule: "aws", Status: models.StatusUnresolved,
		LastDetectedAt: w.base, Details: json.RawMessage(`{}`)}))
	return w
}

func ids(found []models.FindingDetails) []uuid.UUID {
	out := make([]uuid.UUID, len(found))
	for i, f := range found {
		out[i] = f.ID
	}
	return out
}

func equalIDs(t *testing.T, label string, got []uuid.UUID, want ...uuid.UUID) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s: got %v, want %v", label, got, want)
	}
	for i := range got {
		if got[i] != want[i] {
			t.Fatalf("%s: got %v, want %v", label, got, want)
		}
	}
}

func RunStoreContract(t *testing.T, s store.Store, seed Seeder, newProject func(*testing.T) string, inTx InTx) {
	t.Run("lists a project's findings with filters, order and pages", func(t *testing.T) {
		w := seedWorld(t, seed, newProject)
		ctx := t.Context()
		list := func(f models.ListFilter) ([]models.FindingDetails, int) {
			t.Helper()
			if f.Limit == 0 {
				f.Limit = 100
			}
			found, total, err := s.ListByProjectID(ctx, w.project, f)
			if err != nil {
				t.Fatal(err)
			}
			return found, total
		}
		found, total := list(models.ListFilter{Descending: true})
		equalIDs(t, "default order", ids(found), w.a, w.b, w.c)
		if total != 3 {
			t.Fatalf("total = %d", total)
		}
		unresolved := models.StatusUnresolved
		found, _ = list(models.ListFilter{Status: &unresolved, Descending: true})
		equalIDs(t, "status", ids(found), w.a, w.c)
		found, _ = list(models.ListFilter{ResourceID: &w.r2, Descending: true})
		equalIDs(t, "resource", ids(found), w.a, w.b)
		if found[0].Resources[0].ID != w.r2 || found[0].Resources[0].LocationCount != 2 {
			t.Fatalf("filtered resource not first: %+v", found[0].Resources)
		}
		found, _ = list(models.ListFilter{DataSourceID: &w.ds2, Descending: true})
		equalIDs(t, "data source with unlocated finding", ids(found), w.c)
		found, _ = list(models.ListFilter{ScanID: &w.scan1, Descending: true})
		equalIDs(t, "scan", ids(found), w.a)
		if found[0].Resources[0].ID != w.r1 {
			t.Fatalf("scan's resource not first: %+v", found[0].Resources)
		}
		found, _ = list(models.ListFilter{OrderBy: models.OrderByStatus})
		if found[2].ID != w.b {
			t.Fatalf("resolved should sort after unresolved: %v", ids(found))
		}
		found, _ = list(models.ListFilter{OrderBy: models.OrderByAuthor})
		equalIDs(t, "author", ids(found), w.b, w.c, w.a)
		found, _ = list(models.ListFilter{OrderBy: models.OrderByLocationCount, Descending: true})
		if found[0].ID != w.a {
			t.Fatalf("location count order: %v", ids(found))
		}
		found, total = list(models.ListFilter{Descending: true, Offset: 1, Limit: 1})
		equalIDs(t, "page", ids(found), w.b)
		if total != 3 {
			t.Fatalf("paged total = %d", total)
		}
	})

	t.Run("counts a project's findings by status", func(t *testing.T) {
		w := seedWorld(t, seed, newProject)
		n, err := s.CountByProjectID(t.Context(), w.project, models.StatusUnresolved)
		if err != nil || n != 2 {
			t.Fatalf("count = %d %v", n, err)
		}
	})

	t.Run("finds a finding with its resources", func(t *testing.T) {
		w := seedWorld(t, seed, newProject)
		got, err := s.FindByIDWithDetails(t.Context(), w.a)
		if err != nil || got == nil {
			t.Fatalf("find = %v %v", got, err)
		}
		if got.ProjectID != w.project || got.LocationCount != 3 || got.ResourceName != "repo-a" || got.DataSourceName != "ds-one" || got.DataSourceType != "github" {
			t.Fatalf("details = %+v", got)
		}
		if len(got.Resources) != 2 || got.Resources[0].ID != w.r2 || got.Resources[1].LocationCount != 1 {
			t.Fatalf("resources by location count: %+v", got.Resources)
		}
		unlocated, err := s.FindByIDWithDetails(t.Context(), w.c)
		if err != nil || len(unlocated.Resources) != 1 || unlocated.Resources[0].ID != w.r3 || unlocated.Resources[0].LocationCount != 0 {
			t.Fatalf("unlocated resources = %+v %v", unlocated, err)
		}
		missing, err := s.FindByIDWithDetails(t.Context(), uuid.New())
		if err != nil || missing != nil {
			t.Fatalf("missing = %v %v", missing, err)
		}
	})

	t.Run("updates a finding found by its id or a location id", func(t *testing.T) {
		w := seedWorld(t, seed, newProject)
		comment := "rotated"
		resolved := models.StatusResolved
		now := time.Now().UTC().Truncate(time.Millisecond)
		err := inTx(t.Context(), func(ctx context.Context, tx store.Store) error {
			current, err := tx.FindByIDOrLocationIDForUpdate(ctx, w.locA2a)
			if err != nil {
				return err
			}
			if current == nil || current.ID != w.a {
				t.Fatalf("by location id = %+v", current)
			}
			patch, _ := models.PatchFor(current, models.Triage{Status: &resolved, TriageCommentSet: true, TriageComment: &comment}, now, nil)
			return tx.Update(ctx, current.ID, patch)
		})
		if err != nil {
			t.Fatal(err)
		}
		got, _ := s.FindByIDWithDetails(t.Context(), w.a)
		if got.Status != resolved || *got.TriageComment != comment || got.ResolvedAt == nil || !got.TriagedAt.Equal(now) || got.TriagedByUserID != nil {
			t.Fatalf("updated = %+v", got.Finding)
		}
		err = inTx(t.Context(), func(ctx context.Context, tx store.Store) error {
			return tx.Update(ctx, w.a, models.Patch{TriageCommentSet: true})
		})
		if err != nil {
			t.Fatal(err)
		}
		got, _ = s.FindByIDWithDetails(t.Context(), w.a)
		if got.TriageComment != nil || got.Status != resolved {
			t.Fatalf("cleared comment = %+v", got.Finding)
		}
		missing, err := s.FindByIDOrLocationIDForUpdate(t.Context(), uuid.New())
		if err != nil || missing != nil {
			t.Fatalf("missing = %v %v", missing, err)
		}
	})

	t.Run("lists a finding's locations newest first", func(t *testing.T) {
		w := seedWorld(t, seed, newProject)
		locations, total, err := s.ListLocations(t.Context(), w.a, models.LocationFilter{Limit: 100})
		if err != nil || total != 3 || len(locations) != 3 {
			t.Fatalf("locations = %d %d %v", len(locations), total, err)
		}
		if locations[0].ID != w.locA2b || locations[2].ID != w.locA1 || locations[0].ResourceName != "repo-b" {
			t.Fatalf("order = %+v", locations)
		}
		locations, total, err = s.ListLocations(t.Context(), w.a, models.LocationFilter{ResourceID: &w.r1, Limit: 100})
		if err != nil || total != 1 || locations[0].ID != w.locA1 {
			t.Fatalf("by resource = %+v %d %v", locations, total, err)
		}
		locations, total, _ = s.ListLocations(t.Context(), w.a, models.LocationFilter{Offset: 1, Limit: 1})
		if total != 3 || len(locations) != 1 || locations[0].ID != w.locA2a {
			t.Fatalf("page = %+v %d", locations, total)
		}
	})
}
