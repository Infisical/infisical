// Package pamprojecttest holds the in-memory bootstrap store and the contract every store must meet.
package pamprojecttest

import (
	"context"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/project/models"
	"github.com/infisical/api/internal/domain/pam/project/store"
)

// FakeStore keeps one org's PAM state in memory per org ID.
type FakeStore struct {
	mu        sync.Mutex
	Projects  map[uuid.UUID]string
	OrgAdmins map[uuid.UUID]models.OrgAdmins
	Admins    map[string]models.OrgAdmins
	Templates map[string][]models.Template
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{Projects: map[uuid.UUID]string{}, OrgAdmins: map[uuid.UUID]models.OrgAdmins{},
		Admins: map[string]models.OrgAdmins{}, Templates: map[string][]models.Template{}}
}

// Snapshot is for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	projects, admins, templates := clone(f.Projects), clone(f.Admins), clone(f.Templates)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.Projects, f.Admins, f.Templates = projects, admins, templates
	}
}

func clone[K comparable, V any](m map[K]V) map[K]V {
	c := make(map[K]V, len(m))
	for k, v := range m {
		c[k] = v
	}
	return c
}

func (f *FakeStore) LockBootstrap(context.Context, uuid.UUID) error { return nil }

func (f *FakeStore) FindNewestLiveID(_ context.Context, orgID uuid.UUID) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.Projects[orgID], nil
}

func (f *FakeStore) ListOrgAdmins(_ context.Context, orgID uuid.UUID) (models.OrgAdmins, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.OrgAdmins[orgID], nil
}

func (f *FakeStore) AddAdmins(_ context.Context, _ uuid.UUID, projectID string, admins models.OrgAdmins) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Admins[projectID] = admins
	return nil
}

func (f *FakeStore) InsertTemplates(_ context.Context, projectID string, templates []models.Template) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Templates[projectID] = append(f.Templates[projectID], templates...)
	return nil
}

// SetProject records a project as created, as the Projects service would.
func (f *FakeStore) SetProject(orgID uuid.UUID, projectID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Projects[orgID] = projectID
}

func (f *FakeStore) NewOrgWithAdmins(*testing.T) (uuid.UUID, models.OrgAdmins) {
	f.mu.Lock()
	defer f.mu.Unlock()
	orgID := uuid.New()
	admins := models.OrgAdmins{UserIDs: []uuid.UUID{uuid.New()}, IdentityIDs: []uuid.UUID{uuid.New()}, GroupIDs: []uuid.UUID{uuid.New()}}
	f.OrgAdmins[orgID] = admins
	return orgID, admins
}

func (f *FakeStore) NewPamProject(_ *testing.T, orgID uuid.UUID) string {
	id := uuid.NewString()
	f.SetProject(orgID, id)
	return id
}

func (f *FakeStore) SeededAdminCount(_ *testing.T, projectID string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	a := f.Admins[projectID]
	return len(a.UserIDs) + len(a.IdentityIDs) + len(a.GroupIDs)
}

func (f *FakeStore) TemplateCount(_ *testing.T, projectID string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.Templates[projectID])
}
