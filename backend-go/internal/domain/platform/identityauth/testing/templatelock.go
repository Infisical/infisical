package identityauthtest

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/store"
)

// FakeTemplateLocks is an in-memory store.TemplateLockStore over the templates put into it.
type FakeTemplateLocks struct {
	mu        sync.Mutex
	templates map[uuid.UUID]time.Time
}

func NewFakeTemplateLocks() *FakeTemplateLocks {
	return &FakeTemplateLocks{templates: map[uuid.UUID]time.Time{}}
}

// Put records a template as last changed at updatedAt.
func (f *FakeTemplateLocks) Put(templateID uuid.UUID, updatedAt time.Time) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.templates[templateID] = updatedAt
}

func (f *FakeTemplateLocks) Delete(templateID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.templates, templateID)
}

func (f *FakeTemplateLocks) FindTemplateUpdatedAtForShare(_ context.Context, templateID uuid.UUID) (*time.Time, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	updatedAt, ok := f.templates[templateID]
	if !ok {
		return nil, nil
	}
	return &updatedAt, nil
}

// RunTemplateLockContract checks a TemplateLockStore. newTemplate stores a template and returns
// its id and updatedAt.
func RunTemplateLockContract(t *testing.T, s store.TemplateLockStore, newTemplate func(t *testing.T) (uuid.UUID, time.Time)) {
	t.Run("returns the updatedAt of a stored template", func(t *testing.T) {
		id, updatedAt := newTemplate(t)
		got, err := s.FindTemplateUpdatedAtForShare(t.Context(), id)
		if err != nil {
			t.Fatal(err)
		}
		if got == nil || !got.Equal(updatedAt) {
			t.Fatalf("updatedAt = %v, want %v", got, updatedAt)
		}
	})
	t.Run("a missing template is nil without an error", func(t *testing.T) {
		got, err := s.FindTemplateUpdatedAtForShare(t.Context(), uuid.New())
		if err != nil || got != nil {
			t.Fatalf("got %v, %v; want nil, nil", got, err)
		}
	})
}
