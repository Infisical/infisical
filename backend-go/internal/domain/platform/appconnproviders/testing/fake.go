// Package appconnproviderstest holds the in-memory store and the contract every store must meet.
package appconnproviderstest

import (
	"bytes"
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/errutil"
)

type FakeStore struct {
	mu   sync.Mutex
	rows map[uuid.UUID]models.Record
}

func NewFakeStore() *FakeStore { return &FakeStore{rows: map[uuid.UUID]models.Record{}} }

// Seed stores a connection as the owning capability would have created it.
func (f *FakeStore) Seed(rec models.Record) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec.EncryptedCredentials = bytes.Clone(rec.EncryptedCredentials)
	f.rows[rec.ID] = rec
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Connection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	rec.EncryptedCredentials = bytes.Clone(rec.EncryptedCredentials)
	return models.Restore(rec), nil
}

func (f *FakeStore) FindByName(_ context.Context, orgID uuid.UUID, projectID, name string) (*models.Connection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.rows {
		if rec.Name == name && inScope(&rec, orgID, projectID, true) {
			rec.EncryptedCredentials = bytes.Clone(rec.EncryptedCredentials)
			return models.Restore(rec), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error
}

func (f *FakeStore) List(_ context.Context, app models.App, orgID uuid.UUID, projectID string, available bool) ([]*models.Connection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	result := make([]*models.Connection, 0)
	for _, rec := range f.rows {
		if rec.App == app && inScope(&rec, orgID, projectID, available) {
			rec.EncryptedCredentials = bytes.Clone(rec.EncryptedCredentials)
			result = append(result, models.Restore(rec))
		}
	}
	return result, nil
}

func inScope(rec *models.Record, orgID uuid.UUID, projectID string, orgOnly bool) bool {
	if projectID != "" {
		return rec.ProjectID != nil && *rec.ProjectID == projectID
	}
	return rec.OrgID == orgID && (!orgOnly || rec.ProjectID == nil)
}

func (f *FakeStore) Create(_ context.Context, rec models.Record) (*models.Connection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.nameTaken(&rec) {
		return nil, errutil.BadRequest("An App Connection with the name %q already exists", rec.Name)
	}
	rec.ID, rec.Version = uuid.New(), 1
	rec.CreatedAt = time.Now()
	rec.UpdatedAt = rec.CreatedAt
	managed := rec.PlatformManaged != nil && *rec.PlatformManaged
	rec.PlatformManaged = &managed
	rec.EncryptedCredentials = bytes.Clone(rec.EncryptedCredentials)
	f.rows[rec.ID] = rec
	rec.EncryptedCredentials = bytes.Clone(rec.EncryptedCredentials)
	return models.Restore(rec), nil
}

func (f *FakeStore) Update(_ context.Context, id uuid.UUID, changes models.Changes) (*models.Connection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok {
		return nil, nil
	} //nolint:nilnil // absent row is not an error
	if changes.Name != nil {
		rec.Name = *changes.Name
		if f.nameTaken(&rec) {
			return nil, errutil.BadRequest("An App Connection with the name %q already exists", rec.Name)
		}
	}
	if changes.Description != nil {
		rec.Description = *changes.Description
	}
	if changes.EncryptedCredentials != nil {
		rec.EncryptedCredentials = bytes.Clone(changes.EncryptedCredentials)
	}
	rec.UpdatedAt = time.Now()
	f.rows[id] = rec
	rec.EncryptedCredentials = bytes.Clone(rec.EncryptedCredentials)
	return models.Restore(rec), nil
}

func (f *FakeStore) nameTaken(rec *models.Record) bool {
	var project string
	if rec.ProjectID != nil {
		project = *rec.ProjectID
	}
	for id, other := range f.rows {
		if id != rec.ID && other.Name == rec.Name && inScope(&other, rec.OrgID, project, true) {
			return true
		}
	}
	return false
}

func (f *FakeStore) CountInOrgTree(_ context.Context, orgID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, rec := range f.rows {
		if rec.OrgID == orgID {
			count++
		}
	}
	return count, nil
}

func (*FakeStore) Lock(context.Context, uuid.UUID) error                      { return nil }
func (*FakeStore) DeleteRefusal(context.Context, models.App, uuid.UUID) error { return nil }

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) (*models.Connection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok {
		return nil, nil
	} //nolint:nilnil // absent row is not an error
	delete(f.rows, id)
	return models.Restore(rec), nil
}

func (f *FakeStore) ReplaceCredentials(_ context.Context, id uuid.UUID, encrypted, ifCurrent []byte) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok || (ifCurrent != nil && !bytes.Equal(rec.EncryptedCredentials, ifCurrent)) {
		return false, nil
	}
	rec.EncryptedCredentials = bytes.Clone(encrypted)
	f.rows[id] = rec
	return true, nil
}
