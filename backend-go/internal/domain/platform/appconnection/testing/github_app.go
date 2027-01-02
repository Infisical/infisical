package appconnectiontest

import (
	"context"
	"maps"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
)

type FakeGitHubAppStore struct {
	mu     sync.Mutex
	apps   map[uuid.UUID]*models.GitHubApp
	linked map[uuid.UUID]bool
}

func NewFakeGitHubAppStore() *FakeGitHubAppStore {
	return &FakeGitHubAppStore{apps: map[uuid.UUID]*models.GitHubApp{}, linked: map[uuid.UUID]bool{}}
}

func (f *FakeGitHubAppStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	apps, linked := maps.Clone(f.apps), maps.Clone(f.linked)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.apps, f.linked = apps, linked
	}
}

func (f *FakeGitHubAppStore) SetLinked(id uuid.UUID, linked bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.linked[id] = linked
}

func (f *FakeGitHubAppStore) FindByID(_ context.Context, id, orgID uuid.UUID) (*models.GitHubApp, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	app := f.apps[id]
	if app == nil || app.Scope().OrgID != orgID {
		return nil, nil //nolint:nilnil // missing row
	}
	return app, nil
}

func (f *FakeGitHubAppStore) FindByName(_ context.Context, scope models.Scope, name string) (*models.GitHubApp, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.byName(scope, name), nil
}

func (f *FakeGitHubAppStore) byName(scope models.Scope, name string) *models.GitHubApp {
	for _, app := range f.apps {
		if app.Scope() == scope && app.Name() == name {
			return app
		}
	}
	return nil
}

func (f *FakeGitHubAppStore) ListByScope(_ context.Context, scope models.Scope) ([]*models.GitHubApp, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	apps := make([]*models.GitHubApp, 0)
	for _, app := range f.apps {
		if app.Scope() == scope {
			apps = append(apps, app)
		}
	}
	return apps, nil
}

func (f *FakeGitHubAppStore) LockForUpdate(ctx context.Context, id, orgID uuid.UUID) (*models.GitHubApp, error) {
	return f.FindByID(ctx, id, orgID)
}

func (f *FakeGitHubAppStore) InsertIfNameFree(_ context.Context, app *models.GitHubApp) (*models.GitHubApp, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.apps[app.ID()] != nil || f.byName(app.Scope(), app.Name()) != nil {
		return nil, nil //nolint:nilnil // insert conflict
	}
	r := app.Record()
	r.CreatedAt = time.Now().UTC()
	r.UpdatedAt = r.CreatedAt
	stored := models.RestoreGitHubApp(&r)
	f.apps[app.ID()] = stored
	return stored, nil
}

func (f *FakeGitHubAppStore) Delete(_ context.Context, app *models.GitHubApp) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if stored := f.apps[app.ID()]; stored == nil || stored.Scope().OrgID != app.Scope().OrgID {
		return nil
	}
	if f.linked[app.ID()] {
		return app.InUse()
	}
	delete(f.apps, app.ID())
	return nil
}
