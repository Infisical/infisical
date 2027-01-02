// Package identityauthtest provides the in-memory auth method stores and the contract every
// store must pass.
package identityauthtest

import (
	"context"
	"strconv"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/store"
	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// versions hands out the row versions and timestamps a fake store stamps on what it writes.
type versions struct {
	mu  sync.Mutex
	seq int
}

// stamp gives the record a new version, as a write to Postgres gives the row a new xmin.
func (v *versions) stamp(base *mi.AuthMethodRecord, created bool) {
	v.seq++
	now := time.Unix(0, 0).Add(time.Duration(v.seq) * time.Millisecond)
	if created {
		base.CreatedAt = now
	}
	base.UpdatedAt = now
	base.Version = strconv.Itoa(v.seq)
}

func errStale() error {
	return errutil.Conflict("The identity's authentication settings was changed by another request while this one was in progress. Try again.")
}

func errGone() error {
	return errutil.NotFound("The identity's auth method was deleted by another request while this one was in progress.")
}

// FakeAWSStore is an in-memory store.AWSStore.
type FakeAWSStore struct {
	versions
	rows map[uuid.UUID]models.AWSAuthRecord // by identity
}

var _ store.AWSStore = (*FakeAWSStore)(nil)

func NewFakeAWSStore() *FakeAWSStore {
	return &FakeAWSStore{rows: map[uuid.UUID]models.AWSAuthRecord{}}
}

func (f *FakeAWSStore) FindByIdentityID(_ context.Context, identityID string, _ pgtx.ReadFrom) (*models.AWSAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	id, err := uuid.Parse(identityID)
	if err != nil {
		return nil, nil //nolint:nilnil // see store.AWSStore
	}
	if rec, ok := f.rows[id]; ok {
		return models.RestoreAWSAuth(rec), nil
	}
	return nil, nil //nolint:nilnil // see store.AWSStore
}

func (f *FakeAWSStore) Insert(_ context.Context, auth *models.AWSAuth) (*models.AWSAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := auth.Record()
	if _, taken := f.rows[rec.IdentityID]; taken {
		return nil, errutil.DatabaseErr("Failed to query IdentityAwsAuth")
	}
	f.stamp(&rec.AuthMethodRecord, true)
	f.rows[rec.IdentityID] = rec
	return models.RestoreAWSAuth(rec), nil
}

func (f *FakeAWSStore) Update(_ context.Context, auth *models.AWSAuth) (*models.AWSAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := auth.Record()
	current, ok := f.rows[rec.IdentityID]
	if !ok || current.ID != rec.ID {
		return nil, errGone()
	}
	if current.Version != rec.Version {
		return nil, errStale()
	}
	rec.CreatedAt = current.CreatedAt
	f.stamp(&rec.AuthMethodRecord, false)
	f.rows[rec.IdentityID] = rec
	return models.RestoreAWSAuth(rec), nil
}

func (f *FakeAWSStore) DeleteByIdentityID(_ context.Context, identityID string) (*models.AWSAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	id, err := uuid.Parse(identityID)
	if err != nil {
		return nil, nil //nolint:nilnil // see store.AWSStore
	}
	rec, ok := f.rows[id]
	if !ok {
		return nil, nil //nolint:nilnil // see store.AWSStore
	}
	delete(f.rows, id)
	return models.RestoreAWSAuth(rec), nil
}

// Snapshot returns a func that puts the store back as it is now, for pgtx.NewInMemoryRunner.
func (f *FakeAWSStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[uuid.UUID]models.AWSAuthRecord, len(f.rows))
	for id, rec := range f.rows {
		saved[id] = rec
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows = saved
	}
}
