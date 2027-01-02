package certificatetest

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
)

func (f *FakeStore) CountLiveInApplication(_ context.Context, projectID string, applicationID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, rec := range f.certs {
		if rec.ProjectID == projectID && rec.ApplicationID != nil && *rec.ApplicationID == applicationID && models.Restore(rec).IsLive(time.Now()) {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) AssignApplication(_ context.Context, id, applicationID uuid.UUID) (*models.Certificate, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.certs[id]
	if !ok {
		return nil, nil
	}
	f.now = f.now.Add(time.Second)
	rec.ApplicationID, rec.UpdatedAt = &applicationID, f.now
	f.certs[id] = rec
	return models.Restore(rec), nil
}
