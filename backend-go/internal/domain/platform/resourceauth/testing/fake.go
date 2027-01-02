// Package resourceauthtest provides the in-memory stores and the contract every store must pass.
package resourceauthtest

import (
	"context"
	"maps"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/domain/platform/resourceauth/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// FakeStores holds the in-memory state the three fake stores share.
type FakeStores struct {
	mu            sync.Mutex
	bindings      map[string]models.BindingRecord
	tokens        map[string]models.EnrollmentTokenRecord
	identityNames map[string]string
	now           func() time.Time
}

func NewFakeStores() *FakeStores {
	return &FakeStores{
		bindings:      map[string]models.BindingRecord{},
		tokens:        map[string]models.EnrollmentTokenRecord{},
		identityNames: map[string]string{},
		now:           time.Now,
	}
}

func (f *FakeStores) Bindings() store.Bindings                 { return (*fakeBindings)(f) }
func (f *FakeStores) EnrollmentTokens() store.EnrollmentTokens { return (*fakeTokens)(f) }
func (f *FakeStores) IdentityNames() store.IdentityNames       { return (*fakeIdentityNames)(f) }

// AddBinding binds a new resource of the given type to a method with the config.
func (f *FakeStores) AddBinding(resourceType models.ResourceType, method models.MethodType, config models.MethodConfig) *models.Binding {
	binding, err := models.NewBinding(models.ResourceRef{Type: resourceType, ID: uuid.NewString()}, method, config, f.now())
	if err != nil {
		panic(err)
	}
	if err := f.Bindings().Insert(context.Background(), binding); err != nil {
		panic(err)
	}
	stored, err := f.Bindings().FindByID(context.Background(), binding.ID(), pgtx.Primary)
	if err != nil {
		panic(err)
	}
	return stored
}

// AddIdentity names a machine identity.
func (f *FakeStores) AddIdentity(id, name string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.identityNames[id] = name
}

// Snapshot captures the state and returns a function that puts it back (pgtx.NewInMemoryRunner).
func (f *FakeStores) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	bindings, tokens := maps.Clone(f.bindings), maps.Clone(f.tokens)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.bindings, f.tokens = bindings, tokens
	}
}

// Tokens returns every stored token record.
func (f *FakeStores) Tokens() []models.EnrollmentTokenRecord {
	f.mu.Lock()
	defer f.mu.Unlock()
	records := make([]models.EnrollmentTokenRecord, 0, len(f.tokens))
	for id := range f.tokens {
		records = append(records, f.tokens[id])
	}
	return records
}

type fakeBindings FakeStores

func isUUID(s string) bool {
	_, err := uuid.Parse(s)
	return err == nil
}

func (f *fakeBindings) FindByResource(_ context.Context, resource models.ResourceRef, _ pgtx.ReadFrom) (*models.Binding, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for id := range f.bindings {
		if rec := f.bindings[id]; rec.Resource == resource {
			return models.RestoreBinding(&rec), nil
		}
	}
	return nil, nil //nolint:nilnil // see store.Bindings
}

func (f *fakeBindings) FindByID(_ context.Context, id string, _ pgtx.ReadFrom) (*models.Binding, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.bindings[id]; ok {
		return models.RestoreBinding(&rec), nil
	}
	return nil, nil //nolint:nilnil // see store.Bindings
}

func (f *fakeBindings) Insert(_ context.Context, binding *models.Binding) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := binding.Record()
	rec.Config = f.storedConfig(rec.Config, models.MethodConfig{})
	f.bindings[rec.ID] = rec
	return nil
}

func (f *fakeBindings) Save(_ context.Context, binding *models.Binding) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := binding.Record()
	previous, ok := f.bindings[rec.ID]
	if !ok {
		return nil
	}
	rec.CreatedAt = previous.CreatedAt
	rec.Config = f.storedConfig(rec.Config, previous.Config)
	f.bindings[rec.ID] = rec
	return nil
}

// storedConfig does what the config tables do on upsert: a row of the same
// method keeps its id and createdAt, a new one gets them assigned.
func (f *fakeBindings) storedConfig(next, previous models.MethodConfig) models.MethodConfig {
	now := f.now()
	switch {
	case next.Aws != nil:
		rec := next.Aws.Record()
		rec.ID, rec.CreatedAt, rec.UpdatedAt = uuid.NewString(), now, now
		if previous.Aws != nil {
			rec.ID, rec.CreatedAt = previous.Aws.ID(), previous.Aws.Record().CreatedAt
		}
		return models.MethodConfig{Aws: models.RestoreAwsConfig(&rec)}
	case next.Gcp != nil:
		rec := next.Gcp.Record()
		rec.ID, rec.CreatedAt, rec.UpdatedAt = uuid.NewString(), now, now
		if previous.Gcp != nil {
			rec.ID, rec.CreatedAt = previous.Gcp.ID(), previous.Gcp.Record().CreatedAt
		}
		return models.MethodConfig{Gcp: models.RestoreGcpConfig(&rec)}
	case next.Kubernetes != nil:
		rec := next.Kubernetes.Record()
		rec.ID, rec.CreatedAt, rec.UpdatedAt = uuid.NewString(), now, now
		if previous.Kubernetes != nil {
			rec.ID, rec.CreatedAt = previous.Kubernetes.ID(), previous.Kubernetes.Record().CreatedAt
		}
		return models.MethodConfig{Kubernetes: models.RestoreKubernetesConfig(&rec)}
	}
	return models.MethodConfig{}
}

func (f *fakeBindings) ListKubernetesReviewers(_ context.Context, through store.KubernetesReviewer) ([]*models.Binding, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var found []*models.Binding
	for id := range f.bindings {
		rec := f.bindings[id]
		if rec.Method != models.MethodKubernetes || rec.Config.Kubernetes == nil {
			continue
		}
		config := rec.Config.Kubernetes.Record()
		if (through.GatewayID != "" && config.GatewayV2ID == through.GatewayID) ||
			(through.GatewayID == "" && through.GatewayPoolID != "" && config.GatewayPoolID == through.GatewayPoolID) {
			found = append(found, models.RestoreBinding(&rec))
		}
	}
	return found, nil
}

func (f *fakeBindings) LockResource(context.Context, models.ResourceRef) error { return nil }

type fakeTokens FakeStores

func (f *fakeTokens) FindByHash(_ context.Context, tokenHash string) (*models.EnrollmentToken, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for id := range f.tokens {
		if rec := f.tokens[id]; rec.TokenHash == tokenHash {
			return models.RestoreEnrollmentToken(&rec), nil
		}
	}
	return nil, nil //nolint:nilnil // see store.EnrollmentTokens
}

func (f *fakeTokens) HasPending(_ context.Context, bindingID string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for id := range f.tokens {
		if f.tokens[id].BindingID == bindingID {
			return true, nil
		}
	}
	return false, nil
}

func (f *fakeTokens) Insert(_ context.Context, token *models.EnrollmentToken) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tokens[token.ID()] = token.Record()
	return nil
}

func (f *fakeTokens) DeleteByID(_ context.Context, id string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.tokens[id]
	delete(f.tokens, id)
	return ok, nil
}

func (f *fakeTokens) DeleteForBinding(_ context.Context, bindingID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	deleted := 0
	for id := range f.tokens {
		if f.tokens[id].BindingID == bindingID {
			delete(f.tokens, id)
			deleted++
		}
	}
	return deleted, nil
}

type fakeIdentityNames FakeStores

func (f *fakeIdentityNames) FindName(_ context.Context, identityID string) (*string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if name, ok := f.identityNames[identityID]; ok && isUUID(identityID) {
		return &name, nil
	}
	return nil, nil //nolint:nilnil // see store.IdentityNames
}
