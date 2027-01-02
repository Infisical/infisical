// Package accounttest holds the in-memory account store and the contract every store must meet.
package accounttest

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/models"
	"github.com/infisical/api/internal/domain/pam/account/store"
)

// FakeStore is an in-memory store.Store. Templates and folders it joins are registered with AddTemplate
// and AddFolder.
type FakeStore struct {
	mu        sync.Mutex
	accounts  map[uuid.UUID]models.Record
	templates map[uuid.UUID]models.Template
	folders   map[uuid.UUID]string
	stale     map[uuid.UUID]bool
	live      map[uuid.UUID]bool
	sources   map[uuid.UUID][]string
	discovery []store.DiscoveryCredential
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{accounts: map[uuid.UUID]models.Record{}, templates: map[uuid.UUID]models.Template{},
		folders: map[uuid.UUID]string{}, stale: map[uuid.UUID]bool{},
		live: map[uuid.UUID]bool{}, sources: map[uuid.UUID][]string{}}
}

func (f *FakeStore) AddTemplate(id uuid.UUID, t *models.Template) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.templates[id] = *t
}

func (f *FakeStore) AddFolder(id uuid.UUID, name string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.folders[id] = name
}

func (f *FakeStore) MarkStale(id uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.stale[id] = true
}

func (f *FakeStore) Create(_ context.Context, a *models.Account) (*models.Account, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := a.Record()
	now := time.Now().UTC()
	r.CreatedAt, r.UpdatedAt = now, now
	f.accounts[r.ID] = r
	return models.Restore(&r), nil
}

func (f *FakeStore) FindDetail(_ context.Context, id uuid.UUID) (*models.Detail, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.accounts[id]
	if !ok {
		return nil, nil
	}
	d := &models.Detail{Account: models.Restore(&r), Template: f.templates[r.TemplateID], IsStale: f.stale[id]}
	if r.FolderID != nil {
		if name, ok := f.folders[*r.FolderID]; ok {
			d.FolderName = &name
		}
	}
	return d, nil
}

// Count is the number of stored accounts.
func (f *FakeStore) Count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.accounts)
}

// MarkLive gives the account a live session or open access request.
func (f *FakeStore) MarkLive(id uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.live[id] = true
}

// AddDiscoverySource registers a discovery source that uses the account as its credential.
func (f *FakeStore) AddDiscoverySource(accountID uuid.UUID, name string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sources[accountID] = append(f.sources[accountID], name)
}

// SetRotationAccount points an account's rotation at another account.
func (f *FakeStore) SetRotationAccount(id, rotationAccountID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := f.accounts[id]
	r.RotationAccountID = &rotationAccountID
	f.accounts[id] = r
}

// Snapshot returns a function that restores the current accounts, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[uuid.UUID]models.Record, len(f.accounts))
	for k := range f.accounts {
		saved[k] = f.accounts[k]
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.accounts = saved
	}
}

func (f *FakeStore) HasLiveAccess(_ context.Context, id uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.live[id], nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.sources[id]) > 0 {
		return store.ErrStillReferenced
	}
	for other := range f.accounts {
		if rot := f.accounts[other].RotationAccountID; other != id && rot != nil && *rot == id {
			return store.ErrStillReferenced
		}
	}
	delete(f.accounts, id)
	return nil
}

func (f *FakeStore) ListRotationDependents(_ context.Context, id uuid.UUID) ([]*models.Account, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*models.Account
	for other := range f.accounts {
		r := f.accounts[other]
		if other != id && r.RotationAccountID != nil && *r.RotationAccountID == id {
			out = append(out, models.Restore(&r))
		}
	}
	return out, nil
}

func (f *FakeStore) ListDiscoverySourceNames(_ context.Context, id uuid.UUID) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.sources[id]...), nil
}

func (f *FakeStore) SetInternalMetadata(_ context.Context, id uuid.UUID, blob []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.accounts[id]
	if !ok {
		return nil
	}
	r.EncryptedInternalMetadata = blob
	r.UpdatedAt = time.Now().UTC()
	f.accounts[id] = r
	return nil
}

// SetHeartbeat records a health check outcome on the account.
func (f *FakeStore) SetHeartbeat(id uuid.UUID, status string, checkedAt time.Time, encryptedMessage []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := f.accounts[id]
	r.HeartbeatStatus, r.LastHeartbeatAt, r.EncryptedHeartbeatMessage = &status, &checkedAt, encryptedMessage
	f.accounts[id] = r
}

// SetRotationState records a rotation outcome and the discovery fingerprint, which only rotation and discovery write.
func (f *FakeStore) SetRotationState(id uuid.UUID, status string, rotatedAt time.Time, encryptedMessage []byte, fingerprint *string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := f.accounts[id]
	r.RotationStatus, r.LastRotatedAt, r.EncryptedRotationMessage, r.DiscoveryFingerprint = &status, &rotatedAt, encryptedMessage, fingerprint
	f.accounts[id] = r
}

func (f *FakeStore) AddDiscoveryCredential(c store.DiscoveryCredential) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.discovery = append(f.discovery, c)
}

func (f *FakeStore) ListByDiscoveryFingerprint(_ context.Context, projectID, fingerprint string) ([]*models.Account, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*models.Account
	for _, r := range f.accounts {
		if r.ProjectID == projectID && r.DiscoveryFingerprint != nil && *r.DiscoveryFingerprint == fingerprint {
			out = append(out, models.Restore(&r))
		}
	}
	return out, nil
}

// ListDiscoveryCredentials ignores the project: the fake holds one project's sources.
func (f *FakeStore) ListDiscoveryCredentials(context.Context, string) ([]store.DiscoveryCredential, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.discovery), nil
}
