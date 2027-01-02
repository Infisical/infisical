package machineidentitytest

import (
	"context"
	"maps"
	"strconv"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
	"github.com/infisical/api/internal/platform/iputil"
)

const (
	staleAuthMethodSubject = "The identity's authentication settings"
	goneAuthMethodSubject  = "The identity's auth method"
)

func isUUID(s string) bool { return uuid.Validate(s) == nil }

// FakeTokenAuthStore is an in-memory store.TokenAuthStore, keyed by identity id.
type FakeTokenAuthStore struct {
	mu      sync.Mutex
	rows    map[string]models.AuthMethodConfigRecord
	version int
}

func NewFakeTokenAuthStore() *FakeTokenAuthStore {
	return &FakeTokenAuthStore{rows: map[string]models.AuthMethodConfigRecord{}}
}

var _ store.TokenAuthStore = (*FakeTokenAuthStore)(nil)

// Snapshot captures the rows and returns a function that puts them back.
func (f *FakeTokenAuthStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := maps.Clone(f.rows)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows = saved
	}
}

func (f *FakeTokenAuthStore) nextVersion() string {
	f.version++
	return strconv.Itoa(f.version)
}

func (f *FakeTokenAuthStore) FindByIdentityID(_ context.Context, identityID string) (*models.TokenAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[identityID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row
	}
	return models.RestoreTokenAuth(r), nil
}

func (f *FakeTokenAuthStore) FindByIdentityIDOnPrimary(ctx context.Context, identityID string) (*models.TokenAuth, error) {
	return f.FindByIdentityID(ctx, identityID)
}

func (f *FakeTokenAuthStore) Insert(_ context.Context, tokenAuth *models.TokenAuth) (*models.TokenAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := tokenAuth.Record()
	r.Version = f.nextVersion()
	f.rows[r.IdentityID] = r
	return models.RestoreTokenAuth(r), nil
}

func (f *FakeTokenAuthStore) Update(_ context.Context, tokenAuth *models.TokenAuth) (*models.TokenAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := tokenAuth.Record()
	current, ok := f.rows[r.IdentityID]
	if !ok || current.ID != r.ID {
		return nil, models.GoneSaveError(goneAuthMethodSubject)
	}
	if current.Version != r.Version {
		return nil, models.StaleSaveError(staleAuthMethodSubject)
	}
	current.Policy = r.Policy
	current.Version = f.nextVersion()
	f.rows[r.IdentityID] = current
	return models.RestoreTokenAuth(current), nil
}

func (f *FakeTokenAuthStore) DeleteByIdentityID(_ context.Context, identityID string) (*models.TokenAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[identityID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row
	}
	delete(f.rows, identityID)
	return models.RestoreTokenAuth(r), nil
}

func (f *FakeTokenAuthStore) FindTrustedIPs(_ context.Context, identityID string) ([]iputil.TrustedIP, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[identityID]
	return r.Policy.TrustedIPs, ok, nil
}

// FakeUniversalAuthStore is an in-memory store.UniversalAuthStore, keyed by
// identity id. Deleting a config deletes its client secrets, as the foreign key does.
type FakeUniversalAuthStore struct {
	mu      sync.Mutex
	rows    map[string]models.UniversalAuthRecord
	version int
	secrets *FakeClientSecretStore
}

func NewFakeUniversalAuthStore(secrets *FakeClientSecretStore) *FakeUniversalAuthStore {
	return &FakeUniversalAuthStore{rows: map[string]models.UniversalAuthRecord{}, secrets: secrets}
}

var _ store.UniversalAuthStore = (*FakeUniversalAuthStore)(nil)

// Snapshot captures the rows and returns a function that puts them back.
func (f *FakeUniversalAuthStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := maps.Clone(f.rows)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows = saved
	}
}

func (f *FakeUniversalAuthStore) nextVersion() string {
	f.version++
	return strconv.Itoa(f.version)
}

func (f *FakeUniversalAuthStore) FindByIdentityID(_ context.Context, identityID string) (*models.UniversalAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[identityID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row
	}
	return models.RestoreUniversalAuth(r), nil
}

func (f *FakeUniversalAuthStore) FindByIdentityIDOnPrimary(ctx context.Context, identityID string) (*models.UniversalAuth, error) {
	return f.FindByIdentityID(ctx, identityID)
}

func (f *FakeUniversalAuthStore) FindByClientID(_ context.Context, clientID string) (*models.UniversalAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.rows {
		if r.ClientID == clientID {
			return models.RestoreUniversalAuth(r), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row
}

func (f *FakeUniversalAuthStore) Insert(_ context.Context, universalAuth *models.UniversalAuth) (*models.UniversalAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := universalAuth.Record()
	r.Version = f.nextVersion()
	f.rows[r.IdentityID] = r
	return models.RestoreUniversalAuth(r), nil
}

func (f *FakeUniversalAuthStore) Update(_ context.Context, universalAuth *models.UniversalAuth) (*models.UniversalAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := universalAuth.Record()
	current, ok := f.rows[r.IdentityID]
	if !ok || current.ID != r.ID {
		return nil, models.GoneSaveError(goneAuthMethodSubject)
	}
	if current.Version != r.Version {
		return nil, models.StaleSaveError(staleAuthMethodSubject)
	}
	r.CreatedAt, r.UpdatedAt = current.CreatedAt, current.UpdatedAt
	r.Version = f.nextVersion()
	f.rows[r.IdentityID] = r
	return models.RestoreUniversalAuth(r), nil
}

func (f *FakeUniversalAuthStore) DeleteByIdentityID(_ context.Context, identityID string) (*models.UniversalAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[identityID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row
	}
	delete(f.rows, identityID)
	if f.secrets != nil {
		f.secrets.deleteForUniversalAuth(r.ID)
	}
	return models.RestoreUniversalAuth(r), nil
}

func (f *FakeUniversalAuthStore) FindTrustedIPs(_ context.Context, identityID string) ([]iputil.TrustedIP, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[identityID]
	return r.Policy.TrustedIPs, ok, nil
}

// FakeClientSecretStore is an in-memory store.ClientSecretStore.
type FakeClientSecretStore struct {
	mu   sync.Mutex
	rows map[string]models.ClientSecretRecord
	now  func() time.Time
}

func NewFakeClientSecretStore(now func() time.Time) *FakeClientSecretStore {
	return &FakeClientSecretStore{rows: map[string]models.ClientSecretRecord{}, now: now}
}

var _ store.ClientSecretStore = (*FakeClientSecretStore)(nil)

// Snapshot captures the rows and returns a function that puts them back.
func (f *FakeClientSecretStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := maps.Clone(f.rows)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows = saved
	}
}

func (f *FakeClientSecretStore) deleteForUniversalAuth(universalAuthID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	maps.DeleteFunc(f.rows, func(_ string, r models.ClientSecretRecord) bool { return r.UniversalAuthID == universalAuthID })
}

func (f *FakeClientSecretStore) spent(r models.ClientSecretRecord) bool {
	if r.NumUsesLimit > 0 && r.NumUses >= r.NumUsesLimit {
		return true
	}
	if r.TTL <= 0 {
		return false
	}
	ttl := min(r.TTL, models.MaxClientSecretTTLSeconds)
	return r.CreatedAt.Add(time.Duration(ttl) * time.Second).Before(f.now())
}

func (f *FakeClientSecretStore) Insert(_ context.Context, secret *models.ClientSecret) (*models.ClientSecret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := secret.Record()
	f.rows[r.ID] = r
	return models.RestoreClientSecret(r), nil
}

func (f *FakeClientSecretStore) FindByID(_ context.Context, id, universalAuthID string, _ bool) (*models.ClientSecret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[id]
	if !ok || r.UniversalAuthID != universalAuthID {
		return nil, nil //nolint:nilnil // absent row
	}
	return models.RestoreClientSecret(r), nil
}

func (f *FakeClientSecretStore) ListActive(_ context.Context, universalAuthID string, prefix *string, _ bool) ([]*models.ClientSecret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	secrets := []*models.ClientSecret{}
	for _, r := range f.rows {
		if r.UniversalAuthID != universalAuthID || r.Revoked || (prefix != nil && r.Prefix != *prefix) {
			continue
		}
		secrets = append(secrets, models.RestoreClientSecret(r))
	}
	return secrets, nil
}

func (f *FakeClientSecretStore) CountLive(_ context.Context, universalAuthID string, _ bool) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, r := range f.rows {
		if r.UniversalAuthID == universalAuthID && !r.Revoked && !f.spent(r) {
			count++
		}
	}
	return count, nil
}

func (f *FakeClientSecretStore) Update(_ context.Context, secret *models.ClientSecret) (*models.ClientSecret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := secret.Record()
	current, ok := f.rows[r.ID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row
	}
	current.Revoked = r.Revoked
	f.rows[r.ID] = current
	return models.RestoreClientSecret(current), nil
}

func (f *FakeClientSecretStore) RecordUse(_ context.Context, clientSecretID string, now time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r, ok := f.rows[clientSecretID]; ok {
		r.NumUses++
		r.LastUsedAt = &now
		f.rows[clientSecretID] = r
	}
	return nil
}

func (f *FakeClientSecretStore) DeleteExpiredBatch(_ context.Context, limit int) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	deleted := 0
	for id, r := range f.rows {
		if deleted >= limit {
			break
		}
		if r.Revoked || f.spent(r) {
			delete(f.rows, id)
			deleted++
		}
	}
	return deleted, nil
}

// Has reports whether the identity has Token Auth configured.
func (f *FakeTokenAuthStore) Has(identityID string) bool {
	found, _ := f.FindByIdentityID(context.Background(), identityID)
	return found != nil
}

// Has reports whether the identity has Universal Auth configured.
func (f *FakeUniversalAuthStore) Has(identityID string) bool {
	found, _ := f.FindByIdentityID(context.Background(), identityID)
	return found != nil
}
