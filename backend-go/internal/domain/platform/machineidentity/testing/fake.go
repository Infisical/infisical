// Package machineidentitytest holds in-memory stores and the store contracts
// for machine identities.
package machineidentitytest

import (
	"context"
	"maps"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
	"github.com/infisical/api/internal/platform/auth"
)

// FakeIdentityStore is an in-memory store.IdentityStore.
type FakeIdentityStore struct {
	mu          sync.Mutex
	rows        map[string]models.IdentityRecord
	version     int
	authMethods []fakeAuthMethodSource
}

func NewFakeIdentityStore() *FakeIdentityStore {
	return &FakeIdentityStore{rows: map[string]models.IdentityRecord{}}
}

var _ store.IdentityStore = (*FakeIdentityStore)(nil)

// Snapshot captures the rows and returns a function that puts them back.
func (f *FakeIdentityStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := maps.Clone(f.rows)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows = saved
	}
}

func (f *FakeIdentityStore) nextVersion() string {
	f.version++
	return strconv.Itoa(f.version)
}

func (f *FakeIdentityStore) FindByID(_ context.Context, identityID string) (*models.Identity, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[identityID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row
	}
	return models.RestoreIdentity(r), nil
}

func (f *FakeIdentityStore) FindByIDOnPrimary(ctx context.Context, identityID string) (*models.Identity, error) {
	return f.FindByID(ctx, identityID)
}

func (f *FakeIdentityStore) FindByIDs(_ context.Context, identityIDs []string) ([]*models.Identity, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var found []*models.Identity
	for _, id := range identityIDs {
		if r, ok := f.rows[id]; ok {
			found = append(found, models.RestoreIdentity(r))
		}
	}
	return found, nil
}

func (f *FakeIdentityStore) ListOwned(_ context.Context, filter store.OwnedFilter) ([]*models.Identity, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var matches []*models.Identity
	for _, record := range f.rows {
		sameProject := (record.ProjectID == nil) == (filter.ProjectID == nil) && (record.ProjectID == nil || *record.ProjectID == *filter.ProjectID)
		if record.OrgID != filter.OrgID || !sameProject || !strings.Contains(strings.ToLower(record.Name), strings.ToLower(filter.Search)) {
			continue
		}
		matches = append(matches, models.RestoreIdentity(record))
	}
	sort.Slice(matches, func(a, b int) bool { return matches[a].ID() < matches[b].ID() })
	total := len(matches)
	matches = matches[min(filter.Offset, total):]
	if filter.Limit > 0 {
		matches = matches[:min(filter.Limit, len(matches))]
	}
	return matches, total, nil
}

func (f *FakeIdentityStore) SearchByName(_ context.Context, term string, offset, limit int) ([]*models.Identity, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var matches []*models.Identity
	for _, record := range f.rows {
		if strings.Contains(strings.ToLower(record.Name), strings.ToLower(term)) {
			matches = append(matches, models.RestoreIdentity(record))
		}
	}
	sort.Slice(matches, func(a, b int) bool { return matches[a].Name() < matches[b].Name() })
	total := len(matches)
	matches = matches[min(offset, total):]
	return matches[:min(limit, len(matches))], total, nil
}

func (f *FakeIdentityStore) Insert(_ context.Context, identity *models.Identity) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := identity.Record()
	r.Version = f.nextVersion()
	f.rows[r.ID] = r
	return nil
}

func (f *FakeIdentityStore) Update(_ context.Context, identity *models.Identity) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := identity.Record()
	current, ok := f.rows[r.ID]
	if !ok {
		return models.GoneSaveError("The identity")
	}
	if current.Version != r.Version {
		return models.StaleSaveError("The identity")
	}
	current.Name, current.HasDeleteProtection, current.IsDisabled = r.Name, r.HasDeleteProtection, r.IsDisabled
	current.Version = f.nextVersion()
	f.rows[r.ID] = current
	return nil
}

func (f *FakeIdentityStore) DeleteByID(_ context.Context, identityID string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.rows[identityID]
	delete(f.rows, identityID)
	return ok, nil
}

// FakeAccessTokenStore is an in-memory store.AccessTokenStore. It joins the
// identity through identities, like the Postgres store joins the identities table.
type FakeAccessTokenStore struct {
	mu         sync.Mutex
	rows       map[string]models.AccessTokenRecord
	identities *FakeIdentityStore
	now        func() time.Time
	version    int
}

func NewFakeAccessTokenStore(identities *FakeIdentityStore, now func() time.Time) *FakeAccessTokenStore {
	return &FakeAccessTokenStore{rows: map[string]models.AccessTokenRecord{}, identities: identities, now: now}
}

var _ store.AccessTokenStore = (*FakeAccessTokenStore)(nil)

func (f *FakeAccessTokenStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := maps.Clone(f.rows)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows = saved
	}
}

func (f *FakeAccessTokenStore) nextVersion() string {
	f.version++
	return strconv.Itoa(f.version)
}

func (f *FakeAccessTokenStore) Insert(_ context.Context, token *models.AccessToken) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := token.Record()
	r.Version = f.nextVersion()
	f.rows[r.ID] = r
	return nil
}

func (f *FakeAccessTokenStore) FindByID(ctx context.Context, tokenID string) (*store.AccessTokenWithIdentity, error) {
	f.mu.Lock()
	r, ok := f.rows[tokenID]
	f.mu.Unlock()
	if !ok {
		return nil, nil //nolint:nilnil // absent row
	}
	identity, err := f.identities.FindByID(ctx, r.IdentityID)
	if err != nil || identity == nil {
		return nil, err
	}
	return &store.AccessTokenWithIdentity{Token: models.RestoreAccessToken(r), IdentityOrgID: identity.OrgID(), IdentityName: identity.Name()}, nil
}

func (f *FakeAccessTokenStore) FindForAuthMethod(_ context.Context, tokenID string, method auth.IdentityAuthMethod, activeOnly bool) (*models.AccessToken, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[tokenID]
	if !ok || r.AuthMethod != method || (activeOnly && r.Revoked) {
		return nil, nil //nolint:nilnil // absent row
	}
	return models.RestoreAccessToken(r), nil
}

func (f *FakeAccessTokenStore) ListForAuthMethod(_ context.Context, identityID string, method auth.IdentityAuthMethod, offset, limit int) ([]*models.AccessToken, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var matched []models.AccessTokenRecord
	for _, r := range f.rows {
		if r.IdentityID == identityID && r.AuthMethod == method {
			matched = append(matched, r)
		}
	}
	sort.Slice(matched, func(i, j int) bool {
		if !matched[i].UpdatedAt.Equal(matched[j].UpdatedAt) {
			return matched[i].UpdatedAt.After(matched[j].UpdatedAt)
		}
		return matched[i].ID > matched[j].ID
	})
	total := len(matched)
	matched = matched[min(offset, total):]
	matched = matched[:min(limit, len(matched))]
	tokens := make([]*models.AccessToken, len(matched))
	for i, r := range matched {
		tokens[i] = models.RestoreAccessToken(r)
	}
	return tokens, total, nil
}

func (f *FakeAccessTokenStore) CountLiveForAuthMethod(_ context.Context, identityID string, method auth.IdentityAuthMethod) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now, count := f.now(), 0
	for _, r := range f.rows {
		if r.IdentityID != identityID || r.AuthMethod != method || r.Revoked {
			continue
		}
		if r.MaxTTL > 0 && r.CreatedAt.Add(time.Duration(min(r.MaxTTL, models.MaxAccessTokenTTLSeconds))*time.Second).Before(now) {
			continue
		}
		count++
	}
	return count, nil
}

func (f *FakeAccessTokenStore) Update(_ context.Context, token *models.AccessToken) (*models.AccessToken, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := token.Record()
	current, ok := f.rows[r.ID]
	if !ok {
		return nil, models.GoneSaveError("The access token")
	}
	if current.Version != r.Version {
		return nil, models.StaleSaveError("The access token")
	}
	current.Name, current.Revoked = r.Name, r.Revoked
	current.Version = f.nextVersion()
	f.rows[r.ID] = current
	return models.RestoreAccessToken(current), nil
}

func (f *FakeAccessTokenStore) Revoke(_ context.Context, tokenID string) (*models.AccessToken, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[tokenID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row
	}
	r.Revoked = true
	r.Version = f.nextVersion()
	f.rows[tokenID] = r
	return models.RestoreAccessToken(r), nil
}

func (f *FakeAccessTokenStore) DeleteForAuthMethod(_ context.Context, identityID string, method auth.IdentityAuthMethod) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	deleted := 0
	for id, r := range f.rows {
		if r.IdentityID == identityID && r.AuthMethod == method {
			delete(f.rows, id)
			deleted++
		}
	}
	return deleted, nil
}

func (f *FakeAccessTokenStore) DeleteExpiredBatch(_ context.Context, now time.Time, limit int) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	deleted := 0
	for id, r := range f.rows {
		if deleted >= limit {
			break
		}
		issuedAt := r.CreatedAt
		if r.LastRenewedAt != nil {
			issuedAt = *r.LastRenewedAt
		}
		usedUp := r.NumUsesLimit > 0 && r.NumUses >= r.NumUsesLimit
		expired := r.TTL > 0 && issuedAt.Add(time.Duration(min(r.TTL, models.MaxAccessTokenTTLSeconds))*time.Second).Before(now)
		if r.Revoked || usedUp || expired {
			delete(f.rows, id)
			deleted++
		}
	}
	return deleted, nil
}

// FakeRevocationStore is an in-memory store.RevocationStore.
type FakeRevocationStore struct {
	mu   sync.Mutex
	rows map[string]models.RevocationMarkerRecord
	now  func() time.Time
}

func NewFakeRevocationStore(now func() time.Time) *FakeRevocationStore {
	return &FakeRevocationStore{rows: map[string]models.RevocationMarkerRecord{}, now: now}
}

var _ store.RevocationStore = (*FakeRevocationStore)(nil)

func (f *FakeRevocationStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := maps.Clone(f.rows)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows = saved
	}
}

// Count is the number of markers stored, expired ones included.
func (f *FakeRevocationStore) Count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.rows)
}

func (f *FakeRevocationStore) Insert(_ context.Context, marker *models.RevocationMarker) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := marker.Record()
	f.rows[r.ID] = r
	return nil
}

func (f *FakeRevocationStore) DeleteByScope(_ context.Context, identityID, scope string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for id, r := range f.rows {
		if r.IdentityID == identityID && r.Scope != nil && *r.Scope == scope {
			delete(f.rows, id)
		}
	}
	return nil
}

func (f *FakeRevocationStore) FindActiveForToken(_ context.Context, tokenID, identityID string, scopes []string) ([]*models.RevocationMarker, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.now()
	var found []*models.RevocationMarker
	for _, r := range f.rows {
		if r.IdentityID != identityID || !r.ExpiresAt.After(now) {
			continue
		}
		matches := r.ID == tokenID || r.ID == identityID
		for _, scope := range scopes {
			matches = matches || (r.Scope != nil && *r.Scope == scope)
		}
		if matches {
			found = append(found, models.RestoreRevocationMarker(r))
		}
	}
	return found, nil
}

func (f *FakeRevocationStore) DeleteExpiredBatch(_ context.Context, limit int) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now, deleted := f.now(), 0
	for id, r := range f.rows {
		if deleted >= limit {
			break
		}
		if r.ExpiresAt.Before(now) {
			delete(f.rows, id)
			deleted++
		}
	}
	return deleted, nil
}

// ReportAuthMethod makes ListAuthMethods include method for the identities configured reports.
// Call it in the order the API lists auth methods.
func (f *FakeIdentityStore) ReportAuthMethod(method auth.IdentityAuthMethod, configured func(identityID string) bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.authMethods = append(f.authMethods, fakeAuthMethodSource{method: method, configured: configured})
}

type fakeAuthMethodSource struct {
	method     auth.IdentityAuthMethod
	configured func(identityID string) bool
}

func (f *FakeIdentityStore) ListAuthMethods(_ context.Context, identityID string) ([]auth.IdentityAuthMethod, error) {
	f.mu.Lock()
	sources := slices.Clone(f.authMethods)
	f.mu.Unlock()
	var methods []auth.IdentityAuthMethod
	for _, source := range sources {
		if source.configured(identityID) {
			methods = append(methods, source.method)
		}
	}
	return methods, nil
}
