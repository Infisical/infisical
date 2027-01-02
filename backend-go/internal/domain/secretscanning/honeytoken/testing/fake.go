// Package honeytokentest holds the in-memory honey token store and its contract.
package honeytokentest

import (
	"context"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/honeytoken/models"
	"github.com/infisical/api/internal/domain/secretscanning/honeytoken/store"
)

// Seeder creates the rows the store only reads: projects, environments and folders belong to other domains, and
// tokens and events are written by flows not ported yet.
type Seeder interface {
	Environment(ctx context.Context, projectID, slug string) (envID, rootFolderID uuid.UUID, err error)
	Folder(ctx context.Context, parentID uuid.UUID, name string) (uuid.UUID, error)
	SoftDeleteEnvironment(ctx context.Context, envID uuid.UUID) error
	HoneyToken(ctx context.Context, seed HoneyTokenSeed) (uuid.UUID, error)
	Event(ctx context.Context, honeyTokenID uuid.UUID, createdAt time.Time) (uuid.UUID, error)
}

type HoneyTokenSeed struct {
	ProjectID   string
	FolderID    *uuid.UUID
	Name        string
	Status      models.Status
	LastResetAt *time.Time
}

type fakeEnv struct {
	projectID, name, slug string
	deleted               bool
}

type fakeFolder struct {
	envID    uuid.UUID
	parentID *uuid.UUID
	name     string
}

type fakeToken struct {
	models.HoneyToken
	folderID *uuid.UUID
}

type FakeStore struct {
	mu          sync.Mutex
	projectOrgs map[string]uuid.UUID
	envs        map[uuid.UUID]fakeEnv
	folders     map[uuid.UUID]fakeFolder
	tokens      []fakeToken
	events      []models.Event
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{projectOrgs: map[string]uuid.UUID{}, envs: map[uuid.UUID]fakeEnv{}, folders: map[uuid.UUID]fakeFolder{}}
}

// Project registers a project of orgID.
func (f *FakeStore) Project(orgID uuid.UUID) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.projectOrgs[id] = orgID
	return id
}

func (f *FakeStore) Environment(_ context.Context, projectID, slug string) (uuid.UUID, uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	envID, root := uuid.New(), uuid.New()
	f.envs[envID] = fakeEnv{projectID: projectID, name: strings.ToUpper(slug), slug: slug}
	f.folders[root] = fakeFolder{envID: envID, name: "root"}
	return envID, root, nil
}

func (f *FakeStore) Folder(_ context.Context, parentID uuid.UUID, name string) (uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.folders[id] = fakeFolder{envID: f.folders[parentID].envID, parentID: &parentID, name: name}
	return id, nil
}

func (f *FakeStore) SoftDeleteEnvironment(_ context.Context, envID uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	env := f.envs[envID]
	env.deleted = true
	f.envs[envID] = env
	return nil
}

func (f *FakeStore) HoneyToken(_ context.Context, seed HoneyTokenSeed) (uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	status := seed.Status
	if status == "" {
		status = models.StatusActive
	}
	now := time.Now()
	t := fakeToken{folderID: seed.FolderID, HoneyToken: models.HoneyToken{
		ID: uuid.New(), Name: seed.Name, Type: models.TypeAWS, Status: status, ProjectID: seed.ProjectID,
		SecretsMapping: map[string]string{"accessKeyId": "AWS_ACCESS_KEY_ID"}, Config: models.Config{ManagedBy: models.ManagedByInstance},
		LastResetAt: seed.LastResetAt, CreatedAt: now, UpdatedAt: now,
	}}
	f.tokens = append(f.tokens, t)
	return t.ID, nil
}

func (f *FakeStore) Event(_ context.Context, honeyTokenID uuid.UUID, createdAt time.Time) (uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	e := models.Event{ID: uuid.New(), HoneyTokenID: honeyTokenID, EventType: "aws.access-key-used", CreatedAt: createdAt, UpdatedAt: createdAt}
	f.events = append(f.events, e)
	return e.ID, nil
}

func (f *FakeStore) FindLive(_ context.Context, id uuid.UUID) (*models.HoneyToken, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, t := range f.tokens {
		if t.ID != id || t.folderID == nil {
			continue
		}
		ht := t.HoneyToken
		ht.FolderID = *t.folderID
		if folder, ok := f.folders[ht.FolderID]; ok {
			if env, ok := f.envs[folder.envID]; ok && !env.deleted {
				ht.Environment = &models.Environment{ID: folder.envID, Name: env.name, Slug: env.slug}
				ht.FolderName = &folder.name
			}
		}
		return &ht, nil
	}
	return nil, nil
}

func (f *FakeStore) FolderLocation(_ context.Context, projectID string, folderID uuid.UUID) (*models.Location, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	folder, ok := f.folders[folderID]
	if !ok {
		return nil, nil
	}
	env := f.envs[folder.envID]
	if env.projectID != projectID || env.deleted {
		return nil, nil
	}
	var names []string
	for current := folder; current.parentID != nil; current = f.folders[*current.parentID] {
		names = append(names, current.name)
	}
	slices.Reverse(names)
	return &models.Location{EnvironmentSlug: env.slug, SecretPath: "/" + strings.Join(names, "/")}, nil
}

func (f *FakeStore) CountLiveByOrg(_ context.Context, orgID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, t := range f.tokens {
		if org, ok := f.projectOrgs[t.ProjectID]; ok && org == orgID && t.Status != models.StatusRevoked && t.folderID != nil {
			count++
		}
	}
	return count, nil
}

func (f *FakeStore) matchingEvents(honeyTokenID uuid.UUID, since *time.Time) []models.Event {
	var out []models.Event
	for _, e := range f.events {
		if e.HoneyTokenID == honeyTokenID && (since == nil || e.CreatedAt.After(*since)) {
			out = append(out, e)
		}
	}
	return out
}

func (f *FakeStore) ListEvents(_ context.Context, honeyTokenID uuid.UUID, since *time.Time, offset, limit int) ([]models.Event, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	events := f.matchingEvents(honeyTokenID, since)
	slices.SortStableFunc(events, func(a, b models.Event) int { return b.CreatedAt.Compare(a.CreatedAt) })
	events = events[min(offset, len(events)):]
	return append([]models.Event{}, events[:min(limit, len(events))]...), nil
}

func (f *FakeStore) CountEvents(_ context.Context, honeyTokenID uuid.UUID, since *time.Time) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.matchingEvents(honeyTokenID, since)), nil
}
