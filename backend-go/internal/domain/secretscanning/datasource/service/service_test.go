package service_test

import (
	"context"
	"errors"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
	"github.com/infisical/api/internal/domain/secretscanning/datasource/service"
	"github.com/infisical/api/internal/domain/secretscanning/datasource/store"
	datasourcetest "github.com/infisical/api/internal/domain/secretscanning/datasource/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fixture struct {
	svc     *service.Service
	store   *datasourcetest.FakeStore
	actor   *auth.Identity
	project string
	plan    bool
	denied  bool
	checked int
	action  service.Action
	locked  bool
	reaped  []uuid.UUID
	reapErr error
}

func (f *fixture) LockDataSource(context.Context, uuid.UUID) (func(context.Context), error) {
	if f.locked {
		return nil, errors.New("lock held")
	}
	return func(context.Context) {}, nil
}

func (f *fixture) DeleteForDataSource(_ context.Context, _ *pgtx.Tx, id uuid.UUID) error {
	if f.reapErr != nil {
		return f.reapErr
	}
	f.reaped = append(f.reaped, id)
	return nil
}

func (f *fixture) AssertDataSources(_ context.Context, _ *auth.Identity, projectID string, action service.Action) error {
	f.checked++
	f.action = action
	if f.denied || projectID != f.project {
		return errutil.Forbidden("denied")
	}
	return nil
}

func (f *fixture) HasSecretScanning(context.Context, string) bool { return f.plan }

func (f *fixture) RequestProjectID(_ context.Context, _ *auth.Identity, explicit, _ string) (string, error) {
	if explicit != "" && explicit != f.project {
		return "", errutil.NotFound("project not found")
	}
	return f.project, nil
}

func newFixture(t *testing.T) *fixture {
	f := &fixture{store: datasourcetest.NewFakeStore(), project: uuid.NewString(), plan: true,
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}}
	f.svc = service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{Store: f.store, Permission: f, Plan: f, Projects: f,
		Tx: pgtx.NewInMemoryRunner[store.Store](f.store, f.store.Snapshot), Locks: f, Alerts: f})
	return f
}

func status(err error) int {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Status
	}
	return 0
}

func TestOptionsAreSortedByName(t *testing.T) {
	opts := newFixture(t).svc.Options()
	if len(opts) != 3 || opts[0].Name != "Bitbucket" || opts[1].Name != "GitHub" || opts[2].Name != "GitLab" || opts[1].Connection != "github-radar" {
		t.Fatalf("options = %+v", opts)
	}
}

func TestListResolvesTheProjectAndChecksPlanThenPermission(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	conn, _ := f.store.Connection(ctx, f.project, "github-radar", "radar")
	id, _ := f.store.DataSource(ctx, datasourcetest.DataSourceSeed{ProjectID: f.project, ConnectionID: &conn, Name: "gh", Type: models.TypeGitHub, Config: `{}`})

	projectID, got, err := f.svc.List(ctx, f.actor, service.ProjectRef{}, "")
	if err != nil || projectID != f.project || len(got) != 1 || got[0].ID != id {
		t.Fatalf("List = %s %+v %v", projectID, got, err)
	}

	f.plan = false
	if _, _, err := f.svc.List(ctx, f.actor, service.ProjectRef{}, ""); status(err) != 400 || f.checked != 1 {
		t.Fatalf("no plan: err = %v, checked = %d", err, f.checked)
	}
	f.plan, f.denied = true, true
	if _, _, err := f.svc.List(ctx, f.actor, service.ProjectRef{}, ""); status(err) != 403 {
		t.Fatalf("denied: err = %v", err)
	}
	if _, _, err := f.svc.List(ctx, f.actor, service.ProjectRef{Explicit: uuid.NewString()}, ""); status(err) != 404 {
		t.Fatalf("other project: err = %v", err)
	}
}

func TestListWithDetailsSummarizesScans(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	conn, _ := f.store.Connection(ctx, f.project, "gitlab", "gl")
	scanned, _ := f.store.DataSource(ctx, datasourcetest.DataSourceSeed{ProjectID: f.project, ConnectionID: &conn, Name: "a", Type: models.TypeGitLab, Config: `{"scope":"account"}`})
	fresh, _ := f.store.DataSource(ctx, datasourcetest.DataSourceSeed{ProjectID: f.project, ConnectionID: &conn, Name: "b", Type: models.TypeGitLab, Config: `{"scope":"account"}`})
	r, _ := f.store.Resource(ctx, scanned, "repo")
	_, _ = f.store.Resource(ctx, fresh, "repo")
	started := time.Now().Add(-time.Minute)
	scan, _ := f.store.Scan(ctx, datasourcetest.ScanSeed{ResourceID: r, Status: "completed", CreatedAt: started, StartedAt: &started})
	_ = f.store.Finding(ctx, datasourcetest.FindingSeed{ResourceID: r, ScanID: scan, Status: "unresolved"})

	got, err := f.svc.ListWithDetails(ctx, f.actor, f.project)
	if err != nil || len(got) != 2 {
		t.Fatalf("ListWithDetails = %+v %v", got, err)
	}
	if *got[0].LastScanStatus != "completed" || *got[0].UnresolvedFindings != 1 || got[0].ResourceCount != 1 {
		t.Fatalf("scanned = %+v", got[0])
	}
	if got[1].LastScanStatus != nil || got[1].UnresolvedFindings != nil || got[1].ResourceCount != 1 {
		t.Fatalf("fresh = %+v", got[1])
	}

	f.plan = false
	if _, err := f.svc.ListWithDetails(ctx, f.actor, f.project); status(err) != 400 {
		t.Fatalf("no plan: err = %v", err)
	}
}
