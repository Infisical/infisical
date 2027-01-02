package datasourcetest

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
	"github.com/infisical/api/internal/domain/secretscanning/datasource/store"
)

type DataSourceSeed struct {
	ProjectID    string
	ConnectionID *uuid.UUID
	Name         string
	Type         models.Type
	Config       string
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

func RunStoreContract(t *testing.T, s store.Store, seed Seeder, newProject func(t *testing.T) string) {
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
		got := must[[]models.DataSource](t)(s.ListByProjectID(ctx, project))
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

	t.Run("an empty project lists nothing", func(t *testing.T) {
		if got := must[[]models.DataSource](t)(s.ListByProjectID(ctx, newProject(t))); len(got) != 0 {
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
}
