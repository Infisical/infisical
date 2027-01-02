package folderaccesstest

import (
	"context"
	"sort"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/folderaccess/models"
	"github.com/infisical/api/internal/domain/platform/folderaccess/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type FakeStore struct {
	Folder   models.Folder
	Project  string
	Grants   map[uuid.UUID]*models.Grant
	Versions int
}

func NewFake(project string, folder models.Folder) *FakeStore {
	return &FakeStore{Folder: folder, Project: project, Grants: make(map[uuid.UUID]*models.Grant)}
}
func (f *FakeStore) FindFolder(_ context.Context, p, e, path string) (*models.Folder, error) {
	if f.Project != p || f.Folder.Environment != e || f.Folder.Path != path {
		return nil, nil
	}
	folder := f.Folder
	return &folder, nil
}
func (f *FakeStore) ListGrants(_ context.Context, p string, a access.Actor) ([]*models.Grant, error) {
	out := make([]*models.Grant, 0)
	for _, g := range f.Grants {
		r := g.Record()
		if r.ProjectID == p && r.Holder == a {
			out = append(out, g)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i].Record().Folder, out[j].Record().Folder
		if a.Environment != b.Environment {
			return a.Environment < b.Environment
		}
		return a.Path < b.Path
	})
	return out, nil
}
func (f *FakeStore) LockGrant(_ context.Context, p string, id uuid.UUID, a access.Actor) (*models.Grant, error) {
	for _, g := range f.Grants {
		r := g.Record()
		if r.ProjectID == p && r.Folder.ID == id && r.Holder == a {
			return g, nil
		}
	}
	return nil, nil
}
func (f *FakeStore) Insert(ctx context.Context, g *models.Grant) (*models.Grant, error) {
	r := g.Record()
	old, _ := f.LockGrant(ctx, r.ProjectID, r.Folder.ID, r.Holder)
	if old != nil {
		return nil, store.ErrDuplicate
	}
	r.ID = uuid.New()
	r.CreatedAt = time.Now()
	return f.Save(ctx, models.RestoreGrant(r))
}
func (f *FakeStore) Save(_ context.Context, g *models.Grant) (*models.Grant, error) {
	r := g.Record()
	r.UpdatedAt = time.Now()
	saved := models.RestoreGrant(r)
	f.Grants[r.ID] = saved
	return saved, nil
}
func (f *FakeStore) Delete(_ context.Context, g *models.Grant) error {
	delete(f.Grants, g.Record().ID)
	return nil
}
func (f *FakeStore) BumpFolderVersion(context.Context, string) error { f.Versions++; return nil }
func (f *FakeStore) Run(ctx context.Context, fn func(context.Context, store.Store, *pgtx.Tx) error) error {
	snapshot := make(map[uuid.UUID]*models.Grant, len(f.Grants))
	for id, g := range f.Grants {
		snapshot[id] = g
	}
	version := f.Versions
	err := fn(ctx, f, nil)
	if err != nil {
		f.Grants, f.Versions = snapshot, version
	}
	return err
}
func (f *FakeStore) Within(*pgtx.Tx) pgtx.Runner[store.Store] { return f }
