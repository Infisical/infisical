// Package sceptest holds the in-memory SCEP store and the contract every store must satisfy.
package sceptest

import (
	"context"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/scep/models"
	"github.com/infisical/api/internal/domain/certificates/scep/store"
)

type FakeStore struct {
	mu       sync.Mutex
	profiles map[uuid.UUID]models.Profile
	bindings map[[2]uuid.UUID]models.ApplicationBinding
	configs  map[uuid.UUID]models.Config
}

func NewFakeStore() *FakeStore {
	return &FakeStore{
		profiles: map[uuid.UUID]models.Profile{}, bindings: map[[2]uuid.UUID]models.ApplicationBinding{},
		configs: map[uuid.UUID]models.Config{},
	}
}

func (f *FakeStore) PutProfile(p models.Profile) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.profiles[p.ID] = p
}

func (f *FakeStore) PutBinding(applicationID, profileID uuid.UUID, b models.ApplicationBinding) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.bindings[[2]uuid.UUID{applicationID, profileID}] = b
}

func (f *FakeStore) PutConfig(c models.Config) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.configs[c.ID] = c
}

func (f *FakeStore) FindProfile(_ context.Context, id uuid.UUID) (*models.Profile, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if p, ok := f.profiles[id]; ok {
		return &p, nil
	}
	return nil, nil
}

func (f *FakeStore) FindApplicationBinding(_ context.Context, applicationID, profileID uuid.UUID) (*models.ApplicationBinding, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if b, ok := f.bindings[[2]uuid.UUID{applicationID, profileID}]; ok {
		return &b, nil
	}
	return nil, nil
}

func (f *FakeStore) FindConfig(_ context.Context, id uuid.UUID) (*models.Config, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if c, ok := f.configs[id]; ok {
		return &c, nil
	}
	return nil, nil
}

// Fixtures creates the rows the contract reads.
type Fixtures interface {
	// Profile creates a profile, with a SCEP configuration when withConfig is set.
	Profile(t *testing.T, enrollmentType string, withConfig, allowRenewal bool) (profileID uuid.UUID, projectID string)
	// Binding attaches profileID to a new application, with a SCEP configuration when withConfig is set.
	Binding(t *testing.T, profileID uuid.UUID, withConfig bool) (applicationID uuid.UUID)
}

func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := t.Context()

	t.Run("profiles point at their SCEP configuration", func(t *testing.T) {
		id, projectID := fx.Profile(t, "scep", true, true)
		p, err := s.FindProfile(ctx, id)
		if err != nil || p == nil || p.ProjectID != projectID || !p.ServesSCEP() || p.ConfigID == nil {
			t.Fatalf("FindProfile: %+v %v", p, err)
		}
		c, err := s.FindConfig(ctx, *p.ConfigID)
		if err != nil || c == nil || c.ID != *p.ConfigID || !c.AllowCertBasedRenewal || !c.IncludeCACertInResponse || c.RACertificate == "" {
			t.Fatalf("FindConfig: %+v %v", c, err)
		}
	})

	t.Run("bindings point at their own SCEP configuration", func(t *testing.T) {
		profileID, _ := fx.Profile(t, "api", false, false)
		appID := fx.Binding(t, profileID, true)
		b, err := s.FindApplicationBinding(ctx, appID, profileID)
		if err != nil || b == nil || b.ConfigID == nil {
			t.Fatalf("FindApplicationBinding: %+v %v", b, err)
		}
		bare := fx.Binding(t, profileID, false)
		b, err = s.FindApplicationBinding(ctx, bare, profileID)
		if err != nil || b == nil || b.ConfigID != nil {
			t.Fatalf("binding without SCEP: %+v %v", b, err)
		}
	})

	t.Run("missing rows are nil without error", func(t *testing.T) {
		if p, err := s.FindProfile(ctx, uuid.New()); p != nil || err != nil {
			t.Fatalf("FindProfile: %+v %v", p, err)
		}
		if b, err := s.FindApplicationBinding(ctx, uuid.New(), uuid.New()); b != nil || err != nil {
			t.Fatalf("FindApplicationBinding: %+v %v", b, err)
		}
		if c, err := s.FindConfig(ctx, uuid.New()); c != nil || err != nil {
			t.Fatalf("FindConfig: %+v %v", c, err)
		}
	})
}
