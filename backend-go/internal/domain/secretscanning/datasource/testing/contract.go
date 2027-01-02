package datasourcetest

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
	"github.com/infisical/api/internal/domain/secretscanning/datasource/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type DataSourceSeed struct {
	ProjectID    string
	ConnectionID *uuid.UUID
	Name         string
	Type         models.Type
	Config       string
	// HasCredentials stores webhook credentials, as a provider that set up a webhook does.
	HasCredentials bool
}

type ScanSeed struct {
	ResourceID    uuid.UUID
	Status        string
	StatusMessage *string
	CreatedAt     time.Time
	StartedAt     *time.Time
}

// FindingSeed is an unresolved or triaged finding first seen in ResourceID and located in LocatedIn
// (empty for a finding saved before locations existed).
type FindingSeed struct {
	ResourceID uuid.UUID
	ScanID     uuid.UUID
	Status     string
	LocatedIn  []uuid.UUID
}

type Seeder interface {
	Connection(ctx context.Context, projectID, app, name string) (uuid.UUID, error)
	DataSource(ctx context.Context, s DataSourceSeed) (uuid.UUID, error)
	Resource(ctx context.Context, dataSourceID uuid.UUID, name string) (uuid.UUID, error)
	Scan(ctx context.Context, s ScanSeed) (uuid.UUID, error)
	Finding(ctx context.Context, s FindingSeed) error
}

func must[T any](t *testing.T) func(T, error) T {
	return func(v T, err error) T {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
}

// tx runs work in a transaction over the same data as s, for the writes that lock.
func RunStoreContract(t *testing.T, s store.Store, tx pgtx.Runner[store.Store], seed Seeder, newProject func(t *testing.T) string) {
	ctx := t.Context()
	id := must[uuid.UUID](t)
	project := newProject(t)
	conn := id(seed.Connection(ctx, project, "github-radar", "radar"))
	first := id(seed.DataSource(ctx, DataSourceSeed{ProjectID: project, ConnectionID: &conn, Name: "first", Type: models.TypeGitHub, Config: `{}`}))
	time.Sleep(5 * time.Millisecond)
	second := id(seed.DataSource(ctx, DataSourceSeed{ProjectID: project, ConnectionID: &conn, Name: "second", Type: models.TypeBitbucket, Config: `{"workspaceSlug":"ws"}`}))
	id(seed.DataSource(ctx, DataSourceSeed{ProjectID: project, Name: "unconnected", Type: models.TypeGitHub, Config: `{}`}))
	other := newProject(t)
	otherConn := id(seed.Connection(ctx, other, "github-radar", "other"))
	id(seed.DataSource(ctx, DataSourceSeed{ProjectID: other, ConnectionID: &otherConn, Name: "elsewhere", Type: models.TypeGitHub, Config: `{}`}))

	t.Run("lists the project's connected data sources oldest first", func(t *testing.T) {
		got := must[[]models.DataSource](t)(s.ListByProjectID(ctx, project, ""))
		if len(got) != 2 || got[0].ID != first || got[1].ID != second {
			t.Fatalf("ListByProjectID = %+v", got)
		}
		if got[0].Connection == nil || got[0].Connection.ID != conn || got[0].Connection.App != "github-radar" || got[0].Connection.Name != "radar" {
			t.Fatalf("connection = %+v", got[0].Connection)
		}
		if got[1].Type != models.TypeBitbucket || string(got[1].Config) == "" || !got[1].IsDiscoveryEnabled {
			t.Fatalf("data source = %+v", got[1])
		}
	})

	t.Run("filters the list by type", func(t *testing.T) {
		got := must[[]models.DataSource](t)(s.ListByProjectID(ctx, project, models.TypeBitbucket))
		if len(got) != 1 || got[0].ID != second {
			t.Fatalf("ListByProjectID(bitbucket) = %+v", got)
		}
	})

	t.Run("finds a connected data source by id and by name in its project", func(t *testing.T) {
		got := must[*models.DataSource](t)(s.FindByID(ctx, first))
		if got == nil || got.Name != "first" || got.Connection == nil || got.Connection.ID != conn {
			t.Fatalf("FindByID = %+v", got)
		}
		got = must[*models.DataSource](t)(s.FindByName(ctx, project, "second"))
		if got == nil || got.ID != second {
			t.Fatalf("FindByName = %+v", got)
		}
		if got := must[*models.DataSource](t)(s.FindByName(ctx, project, "elsewhere")); got != nil {
			t.Fatalf("FindByName(other project) = %+v", got)
		}
		if got := must[*models.DataSource](t)(s.FindByName(ctx, project, "unconnected")); got != nil {
			t.Fatalf("FindByName(unconnected) = %+v", got)
		}
		if got := must[*models.DataSource](t)(s.FindByID(ctx, uuid.New())); got != nil {
			t.Fatalf("FindByID(missing) = %+v", got)
		}
	})

	t.Run("an empty project lists nothing", func(t *testing.T) {
		if got := must[[]models.DataSource](t)(s.ListByProjectID(ctx, newProject(t), "")); len(got) != 0 {
			t.Fatalf("ListByProjectID = %+v", got)
		}
	})

	r1 := id(seed.Resource(ctx, first, "r1"))
	r2 := id(seed.Resource(ctx, first, "r2"))
	r3 := id(seed.Resource(ctx, second, "r3"))
	started := time.Now().Add(-time.Hour).UTC().Truncate(time.Millisecond)
	scan := id(seed.Scan(ctx, ScanSeed{ResourceID: r1, Status: "completed", CreatedAt: started, StartedAt: &started}))
	id(seed.Scan(ctx, ScanSeed{ResourceID: r2, Status: "queued", CreatedAt: time.Now()}))
	for _, f := range []FindingSeed{
		{ResourceID: r1, ScanID: scan, Status: "unresolved", LocatedIn: []uuid.UUID{r1, r2}},
		{ResourceID: r1, ScanID: scan, Status: "unresolved"},
		{ResourceID: r1, ScanID: scan, Status: "resolved", LocatedIn: []uuid.UUID{r1}},
		{ResourceID: r3, ScanID: scan, Status: "unresolved", LocatedIn: []uuid.UUID{r1, r3}},
	} {
		if err := seed.Finding(ctx, f); err != nil {
			t.Fatal(err)
		}
	}
	ids := []uuid.UUID{first, second}

	t.Run("lists scans of every resource", func(t *testing.T) {
		got := must[[]models.Scan](t)(s.ListScans(ctx, ids))
		if len(got) != 2 || got[0].DataSourceID != first || got[1].DataSourceID != first {
			t.Fatalf("ListScans = %+v", got)
		}
	})

	t.Run("counts resources", func(t *testing.T) {
		got := must[map[uuid.UUID]int](t)(s.CountResources(ctx, ids))
		if got[first] != 2 || got[second] != 1 {
			t.Fatalf("CountResources = %v", got)
		}
	})

	t.Run("counts unresolved findings once per data source", func(t *testing.T) {
		got := must[map[uuid.UUID]int](t)(s.CountUnresolvedFindings(ctx, ids))
		if got[first] != 3 || got[second] != 1 {
			t.Fatalf("CountUnresolvedFindings = %v", got)
		}
	})

	t.Run("lists a data source's resources", func(t *testing.T) {
		got := must[[]models.Resource](t)(s.ListResources(ctx, first))
		names := map[string]bool{}
		for _, r := range got {
			names[r.Name] = r.DataSourceID == first
		}
		if len(got) != 2 || !names["r1"] || !names["r2"] {
			t.Fatalf("ListResources = %+v", got)
		}
	})

	summaries := func(t *testing.T, filter models.ResourceFilter) ([]string, int) {
		got, total, err := s.ListResourceSummaries(ctx, first, filter)
		if err != nil {
			t.Fatal(err)
		}
		names := make([]string, len(got))
		for i, r := range got {
			names[i] = r.Name
		}
		return names, total
	}

	t.Run("summarizes resources with their last scan and unresolved findings", func(t *testing.T) {
		got, total, err := s.ListResourceSummaries(ctx, first, models.ResourceFilter{OrderBy: models.ResourceOrderByName, Limit: 100})
		if err != nil {
			t.Fatal(err)
		}
		if total != 2 || len(got) != 2 || got[0].ID != r1 || got[1].ID != r2 {
			t.Fatalf("ListResourceSummaries = %+v (total %d)", got, total)
		}
		if got[0].LastScanStatus == nil || *got[0].LastScanStatus != "completed" || got[0].LastScannedAt == nil || got[0].UnresolvedFindings != 3 {
			t.Fatalf("r1 = %+v", got[0])
		}
		if got[1].LastScanStatus == nil || *got[1].LastScanStatus != "queued" || got[1].LastScannedAt != nil || got[1].UnresolvedFindings != 1 {
			t.Fatalf("r2 = %+v", got[1])
		}
	})

	t.Run("sorts, searches and pages resources", func(t *testing.T) {
		for _, c := range []struct {
			filter models.ResourceFilter
			want   string
			total  int
		}{
			{models.ResourceFilter{OrderBy: models.ResourceOrderByName, Descending: true, Limit: 100}, "r2,r1", 2},
			{models.ResourceFilter{OrderBy: models.ResourceOrderByStatus, Limit: 100}, "r1,r2", 2},
			{models.ResourceFilter{OrderBy: models.ResourceOrderByStatus, Descending: true, Limit: 100}, "r2,r1", 2},
			{models.ResourceFilter{OrderBy: models.ResourceOrderByLastScanned, Descending: true, Limit: 100}, "r1,r2", 2},
			{models.ResourceFilter{OrderBy: models.ResourceOrderByName, Search: "2", Limit: 100}, "r2", 1},
			{models.ResourceFilter{OrderBy: models.ResourceOrderByName, Search: "%", Limit: 100}, "", 0},
			{models.ResourceFilter{OrderBy: models.ResourceOrderByName, Offset: 1, Limit: 1}, "r2", 2},
		} {
			names, total := summaries(t, c.filter)
			if strings.Join(names, ",") != c.want || total != c.total {
				t.Fatalf("%+v: got %v (total %d), want %s (total %d)", c.filter, names, total, c.want, c.total)
			}
		}
	})

	t.Run("lists a data source's scans", func(t *testing.T) {
		got := must[[]models.ScanRecord](t)(s.ListScanRecords(ctx, first))
		if len(got) != 2 {
			t.Fatalf("ListScanRecords = %+v", got)
		}
		if got := must[[]models.ScanRecord](t)(s.ListScanRecords(ctx, second)); len(got) != 0 {
			t.Fatalf("ListScanRecords(second) = %+v", got)
		}
	})

	t.Run("counts the distinct findings each scan located", func(t *testing.T) {
		got := must[[]models.ScanWithFindings](t)(s.ListScansWithFindings(ctx, first))
		if len(got) != 2 {
			t.Fatalf("ListScansWithFindings = %+v", got)
		}
		for _, sc := range got {
			switch sc.ID {
			case scan:
				if sc.UnresolvedFindings != 2 || sc.ResolvedFindings != 1 || sc.ResourceName != "r1" || sc.Type != "full-scan" {
					t.Fatalf("completed scan = %+v", sc)
				}
			default:
				if sc.UnresolvedFindings != 0 || sc.ResolvedFindings != 0 || sc.ResourceName != "r2" {
					t.Fatalf("queued scan = %+v", sc)
				}
			}
		}
	})

	t.Run("reports whether a data source stored webhook credentials", func(t *testing.T) {
		withCredentials := id(seed.DataSource(ctx, DataSourceSeed{ProjectID: project, ConnectionID: &conn, Name: "hooked", Type: models.TypeGitLab, Config: `{}`, HasCredentials: true}))
		if got := must[*models.DataSource](t)(s.FindByID(ctx, withCredentials)); got == nil || !got.HasCredentials {
			t.Fatalf("FindByID(with credentials) = %+v", got)
		}
		if got := must[*models.DataSource](t)(s.FindByID(ctx, first)); got == nil || got.HasCredentials {
			t.Fatalf("FindByID(without credentials) = %+v", got)
		}
	})

	t.Run("finds a resource only in its own data source", func(t *testing.T) {
		if got := must[*models.Resource](t)(s.FindResource(ctx, first, r1)); got == nil || got.Name != "r1" {
			t.Fatalf("FindResource = %+v", got)
		}
		if got := must[*models.Resource](t)(s.FindResource(ctx, second, r1)); got != nil {
			t.Fatalf("FindResource(other data source) = %+v", got)
		}
	})

	t.Run("detaches a resource's findings before deleting it, keeping findings found elsewhere", func(t *testing.T) {
		p := newProject(t)
		c := id(seed.Connection(ctx, p, "github-radar", "detach"))
		ds := id(seed.DataSource(ctx, DataSourceSeed{ProjectID: p, ConnectionID: &c, Name: "detach", Type: models.TypeGitHub, Config: `{}`}))
		a, b := id(seed.Resource(ctx, ds, "a")), id(seed.Resource(ctx, ds, "b"))
		now := time.Now()
		scanA := id(seed.Scan(ctx, ScanSeed{ResourceID: a, Status: "completed", CreatedAt: now, StartedAt: &now}))
		scanB := id(seed.Scan(ctx, ScanSeed{ResourceID: b, Status: "completed", CreatedAt: now, StartedAt: &now}))
		for _, f := range []FindingSeed{
			// The seeder gives every location the finding's scan, so this one uses b's scan, which outlives a.
			{ResourceID: a, ScanID: scanB, Status: "unresolved", LocatedIn: []uuid.UUID{a, b}},
			{ResourceID: a, ScanID: scanA, Status: "unresolved", LocatedIn: []uuid.UUID{a}},
			{ResourceID: a, ScanID: scanA, Status: "unresolved"},
			{ResourceID: b, ScanID: scanB, Status: "unresolved", LocatedIn: []uuid.UUID{b}},
		} {
			if err := seed.Finding(ctx, f); err != nil {
				t.Fatal(err)
			}
		}
		scope := models.DetachScope{ResourceIDs: []uuid.UUID{a}}

		batches := 0
		for {
			var detached int
			err := tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
				var err error
				detached, err = st.DetachFindings(ctx, p, scope, 2)
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			batches++
			if detached < 2 {
				break
			}
		}
		if batches != 2 {
			t.Fatalf("batches = %d, want 2 (3 findings in batches of 2)", batches)
		}
		err := tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
			if _, err := st.DetachFindings(ctx, p, scope, 0); err != nil {
				return err
			}
			return st.DeleteResource(ctx, a)
		})
		if err != nil {
			t.Fatal(err)
		}

		if got := must[map[uuid.UUID]int](t)(s.CountUnresolvedFindings(ctx, []uuid.UUID{ds})); got[ds] != 2 {
			t.Fatalf("unresolved findings = %d, want 2", got[ds])
		}
		resources := must[[]models.Resource](t)(s.ListResources(ctx, ds))
		if len(resources) != 1 || resources[0].ID != b {
			t.Fatalf("resources = %+v", resources)
		}
		if scans := must[[]models.ScanRecord](t)(s.ListScanRecords(ctx, ds)); len(scans) != 1 || scans[0].ID != scanB {
			t.Fatalf("scans = %+v", scans)
		}

		err = tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
			if _, err := st.DetachFindings(ctx, p, models.DetachScope{DataSourceID: &ds}, 0); err != nil {
				return err
			}
			return st.DeleteDataSource(ctx, ds)
		})
		if err != nil {
			t.Fatal(err)
		}
		if got := must[*models.DataSource](t)(s.FindByID(ctx, ds)); got != nil {
			t.Fatalf("deleted data source still found: %+v", got)
		}
		if got := must[map[uuid.UUID]int](t)(s.CountUnresolvedFindings(ctx, []uuid.UUID{ds})); got[ds] != 0 {
			t.Fatalf("unresolved findings after delete = %d", got[ds])
		}
		if got := must[[]models.Resource](t)(s.ListResources(ctx, ds)); len(got) != 0 {
			t.Fatalf("resources after delete = %+v", got)
		}
	})
}
