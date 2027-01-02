package appconnectiontest

import (
	"context"
	"errors"
	"maps"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type FakeRotationStore struct {
	mu          sync.Mutex
	rows        map[uuid.UUID]*models.CredentialRotationRecord
	connections store.Store
}

func NewFakeRotationStore(connections store.Store) *FakeRotationStore {
	return &FakeRotationStore{rows: map[uuid.UUID]*models.CredentialRotationRecord{}, connections: connections}
}

func (f *FakeRotationStore) Snapshot() func() {
	f.mu.Lock()
	rows := maps.Clone(f.rows)
	f.mu.Unlock()
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows = rows
	}
}

func (f *FakeRotationStore) FindByConnection(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.CredentialRotation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.rows {
		if r.ConnectionID == id {
			return f.restore(ctx, r, from)
		}
	}
	return nil, nil //nolint:nilnil // Missing rows are not errors.
}

func (f *FakeRotationStore) FindByID(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.CredentialRotation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[id]
	if !ok {
		return nil, nil
	} //nolint:nilnil // Missing rows are not errors.
	return f.restore(ctx, r, from)
}

func (f *FakeRotationStore) restore(ctx context.Context, r *models.CredentialRotationRecord, from pgtx.ReadFrom) (*models.CredentialRotation, error) {
	c, err := f.connections.FindByID(ctx, r.ConnectionID, from)
	if err != nil || c == nil {
		return nil, err
	}
	return models.RestoreCredentialRotation(r), nil
}

func (f *FakeRotationStore) Insert(ctx context.Context, rotation *models.CredentialRotation) (*models.CredentialRotation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := rotation.Record()
	if c, err := f.connections.FindByID(ctx, r.ConnectionID, pgtx.Primary); err != nil {
		return nil, err
	} else if c == nil {
		return nil, errors.New("rotation connection does not exist")
	}
	for _, current := range f.rows {
		if r.ID == current.ID || r.ConnectionID == current.ConnectionID {
			return nil, errors.New("rotation already exists")
		}
	}
	f.rows[r.ID] = &r
	return models.RestoreCredentialRotation(&r), nil
}

func (f *FakeRotationStore) Save(_ context.Context, rotation *models.CredentialRotation) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, fields := rotation.Record(), rotation.Changed()
	stored, ok := f.rows[r.ID]
	if !ok || fields == (models.RotationFields{}) {
		return nil
	}
	cur := *stored
	days, at := cur.Schedule.Interval(), cur.Schedule.At()
	if fields.Interval {
		days = r.Schedule.Interval()
	}
	if fields.Time {
		at = r.Schedule.At()
	}
	var err error
	cur.Schedule, err = models.NewRotationSchedule(days, at)
	if err != nil {
		return err
	}
	if fields.NextRun {
		cur.NextRotationAt = r.NextRotationAt
	}
	if fields.Attempt {
		cur.Status, cur.LastAttemptedAt, cur.LastJobID = r.Status, r.LastAttemptedAt, r.LastJobID
	}
	if fields.Generated {
		cur.ActiveIndex, cur.LastRotatedAt, cur.EncryptedGenerated = r.ActiveIndex, r.LastRotatedAt, r.EncryptedGenerated
	}
	if fields.Message {
		cur.EncryptedMessage = r.EncryptedMessage
	}
	cur.UpdatedAt = time.Now()
	f.rows[r.ID] = &cur
	return nil
}

func (f *FakeRotationStore) ListDue(ctx context.Context, by time.Time) ([]*models.CredentialRotation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]*models.CredentialRotation, 0, len(f.rows))
	for _, r := range f.rows {
		if r.NextRotationAt == nil || r.NextRotationAt.After(by) {
			continue
		}
		c, err := f.connections.FindByID(ctx, r.ConnectionID, pgtx.Replica)
		if err != nil {
			return nil, err
		}
		if c != nil && c.IsAutoRotationEnabled() {
			out = append(out, models.RestoreCredentialRotation(r))
		}
	}
	return out, nil
}
