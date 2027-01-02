// Package kmscoretest has the in-memory KMS Core stores and the contract every
// implementation of them must pass.
package kmscoretest

import (
	"context"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/domain/platform/kmscore/store"
)

type fakeOrg struct {
	rootOrgID *uuid.UUID
	key       models.OrganizationKey
}

type fakeProject struct {
	projectType     string
	pendingDeletion bool
	key             models.ProjectKey
}

type fakeState struct {
	keys        map[uuid.UUID]*models.KmsKey
	keyVersions []*models.KeyVersion
	orgs        map[uuid.UUID]*fakeOrg
	projects    map[string]*fakeProject
	rootConfigs map[uuid.UUID]*models.RootKeyConfig
	kekHistory  []*models.KekHistoryEntry
	legacyKey   *models.LegacyEncryptionKey
}

// Fake holds every KMS Core table in memory. The methods named after a store
// return that store's view of the shared state.
type Fake struct {
	mu    sync.Mutex
	state fakeState
	clock time.Time
	// Locked records the advisory locks taken, in order.
	Locked []string
}

func NewFake() *Fake {
	return &Fake{
		clock: time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC),
		state: fakeState{
			keys: map[uuid.UUID]*models.KmsKey{}, orgs: map[uuid.UUID]*fakeOrg{},
			projects: map[string]*fakeProject{}, rootConfigs: map[uuid.UUID]*models.RootKeyConfig{},
		},
	}
}

// tick returns a timestamp later than every one handed out before.
func (f *Fake) tick() time.Time {
	f.clock = f.clock.Add(time.Millisecond)
	return f.clock
}

// AddOrganization seeds an organization; rootOrgID is nil for a root org.
func (f *Fake) AddOrganization(id uuid.UUID, rootOrgID *uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state.orgs[id] = &fakeOrg{rootOrgID: rootOrgID, key: models.OrganizationKey{OrgID: id}}
}

// AddProject seeds a project of the given type.
func (f *Fake) AddProject(id string, orgID uuid.UUID, projectType string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state.projects[id] = &fakeProject{projectType: projectType, key: models.ProjectKey{ProjectID: id, OrgID: orgID}}
}

// MarkProjectPendingDeletion mirrors a project whose deleteAfter is set.
func (f *Fake) MarkProjectPendingDeletion(id string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state.projects[id].pendingDeletion = true
}

func cloneOrgKey(k models.OrganizationKey) *models.OrganizationKey {
	if k.KmsKeyID != nil {
		id := *k.KmsKeyID
		k.KmsKeyID = &id
	}
	k.EncryptedDataKey = slices.Clone(k.EncryptedDataKey)
	return &k
}

func cloneProjectKey(k models.ProjectKey) *models.ProjectKey {
	if k.KmsKeyID != nil {
		id := *k.KmsKeyID
		k.KmsKeyID = &id
	}
	if k.CertificateKmsKeyID != nil {
		id := *k.CertificateKmsKeyID
		k.CertificateKmsKeyID = &id
	}
	k.EncryptedDataKey = slices.Clone(k.EncryptedDataKey)
	return &k
}

func cloneVersion(v *models.KeyVersion) *models.KeyVersion {
	c := *v
	c.EncryptedKey = slices.Clone(v.EncryptedKey)
	return &c
}

func cloneHistory(e *models.KekHistoryEntry) *models.KekHistoryEntry {
	c := *e
	return &c
}

// Snapshot copies the state and returns a function that puts it back; pass it
// to pgtx.NewInMemoryRunner so a failed unit of work rolls back.
func (f *Fake) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := f.copyState()
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.state = saved
	}
}

func (f *Fake) copyState() fakeState {
	s := fakeState{
		keys: map[uuid.UUID]*models.KmsKey{}, orgs: map[uuid.UUID]*fakeOrg{},
		projects: map[string]*fakeProject{}, rootConfigs: map[uuid.UUID]*models.RootKeyConfig{},
	}
	for id, k := range f.state.keys {
		s.keys[id] = k.Clone()
	}
	for _, v := range f.state.keyVersions {
		s.keyVersions = append(s.keyVersions, cloneVersion(v))
	}
	for id, o := range f.state.orgs {
		s.orgs[id] = &fakeOrg{rootOrgID: o.rootOrgID, key: *cloneOrgKey(o.key)}
	}
	for id, p := range f.state.projects {
		s.projects[id] = &fakeProject{projectType: p.projectType, pendingDeletion: p.pendingDeletion, key: *cloneProjectKey(p.key)}
	}
	for id, c := range f.state.rootConfigs {
		s.rootConfigs[id] = c.Clone()
	}
	for _, e := range f.state.kekHistory {
		s.kekHistory = append(s.kekHistory, cloneHistory(e))
	}
	if f.state.legacyKey != nil {
		legacy := *f.state.legacyKey
		s.legacyKey = &legacy
	}
	return s
}

func (f *Fake) Keys() store.KeyStore                         { return (*fakeKeys)(f) }
func (f *Fake) KeyVersions() store.KeyVersionStore           { return (*fakeKeyVersions)(f) }
func (f *Fake) OrganizationKeys() store.OrganizationKeyStore { return (*fakeOrgKeys)(f) }
func (f *Fake) ProjectKeys() store.ProjectKeyStore           { return (*fakeProjectKeys)(f) }
func (f *Fake) RootKeyConfigs() store.RootKeyConfigStore     { return (*fakeRootConfigs)(f) }
func (f *Fake) KekHistory() store.KekHistoryStore            { return (*fakeKekHistory)(f) }
func (f *Fake) LegacyKeys() store.LegacyKeyStore             { return (*fakeLegacyKeys)(f) }
func (f *Fake) Locks() store.Locks                           { return (*fakeLocks)(f) }

type fakeKeys Fake

func (s *fakeKeys) sortedKeys(match func(*models.KmsKey) bool) []*models.KmsKey {
	var keys []*models.KmsKey
	for _, k := range s.state.keys {
		if match(k) {
			keys = append(keys, k.Clone())
		}
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i].CreatedAt.Before(keys[j].CreatedAt) })
	return keys
}

func (s *fakeKeys) Find(_ context.Context, filter store.KeyFilter) ([]*models.KmsKey, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if filter.IDs != nil && len(filter.IDs) == 0 {
		return nil, nil
	}
	return s.sortedKeys(func(k *models.KmsKey) bool {
		switch {
		case filter.ID != nil && k.ID != *filter.ID,
			filter.IDs != nil && !slices.Contains(filter.IDs, k.ID),
			filter.OrgID != nil && k.OrgID != *filter.OrgID,
			filter.NoProject && k.ProjectID != nil,
			!filter.NoProject && filter.ProjectID != nil && (k.ProjectID == nil || *k.ProjectID != *filter.ProjectID),
			filter.Name != nil && k.Name != *filter.Name,
			filter.IsReserved != nil && k.IsReserved != *filter.IsReserved,
			filter.KeyUsage != nil && k.KeyUsage != *filter.KeyUsage,
			filter.IsExternal != nil && (k.External != nil) != *filter.IsExternal:
			return false
		}
		return true
	}), nil
}

func (s *fakeKeys) FindByID(_ context.Context, id uuid.UUID) (*models.KmsKey, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if k, ok := s.state.keys[id]; ok {
		return k.Clone(), nil
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.KeyStore
}

func (s *fakeKeys) FindForUpdate(ctx context.Context, id uuid.UUID) (*models.KmsKey, error) {
	return s.FindByID(ctx, id)
}

func (s *fakeKeys) FindPublishedByID(_ context.Context, id uuid.UUID) (*models.KmsKey, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	k, ok := s.state.keys[id]
	if !ok || !k.IsPublicKeyPublished || k.ProjectID == nil {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.KeyStore
	}
	if p, ok := s.state.projects[*k.ProjectID]; !ok || p.pendingDeletion {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.KeyStore
	}
	return k.Clone(), nil
}

func (s *fakeKeys) ListProjectKeys(_ context.Context, query store.KeyPageQuery) ([]*models.KmsKey, int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	search := strings.ToLower(query.Search)
	keys := s.sortedKeys(func(k *models.KmsKey) bool {
		if k.ProjectID == nil || *k.ProjectID != query.ProjectID || k.IsReserved || k.Internal == nil {
			return false
		}
		return search == "" || strings.Contains(strings.ToLower(k.Name), search) || strings.Contains(k.ID.String(), search)
	})
	sort.SliceStable(keys, func(i, j int) bool {
		a, b := keys[i], keys[j]
		if query.Descending {
			a, b = b, a
		}
		switch query.OrderBy {
		case "createdAt":
			return a.CreatedAt.Before(b.CreatedAt)
		case "updatedAt":
			return a.UpdatedAt.Before(b.UpdatedAt)
		default:
			return a.Name < b.Name
		}
	})
	total := len(keys)
	if query.Limit > 0 {
		start := min(query.Offset, total)
		keys = keys[start:min(start+query.Limit, total)]
	}
	if len(keys) == 0 {
		keys = nil
	}
	return keys, total, nil
}

func (s *fakeKeys) CountProjectKeysInOrg(_ context.Context, orgID uuid.UUID, projectType string) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	count := 0
	for _, k := range s.state.keys {
		if k.ProjectID == nil {
			continue
		}
		p, ok := s.state.projects[*k.ProjectID]
		if ok && p.key.OrgID == orgID && !p.pendingDeletion && p.projectType == projectType {
			count++
		}
	}
	return count, nil
}

func (s *fakeKeys) rootOf(orgID uuid.UUID) uuid.UUID {
	if o, ok := s.state.orgs[orgID]; ok && o.rootOrgID != nil {
		return *o.rootOrgID
	}
	return orgID
}

func (s *fakeKeys) CountExternalInOrgTree(_ context.Context, orgID uuid.UUID) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.state.orgs[orgID]; !ok {
		return 0, nil
	}
	root := s.rootOf(orgID)
	count := 0
	for _, k := range s.state.keys {
		if _, known := s.state.orgs[k.OrgID]; known && k.External != nil && s.rootOf(k.OrgID) == root {
			count++
		}
	}
	return count, nil
}

func (s *fakeKeys) Insert(_ context.Context, key *models.KmsKey) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	stored := key.Clone()
	now := (*Fake)(s).tick()
	stored.CreatedAt, stored.UpdatedAt = now, now
	s.state.keys[key.ID] = stored
	return nil
}

func (s *fakeKeys) Save(_ context.Context, key *models.KmsKey) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	current, ok := s.state.keys[key.ID]
	if !ok {
		return nil
	}
	stored := key.Clone()
	// Ownership, usage and the reserved flag are fixed at creation.
	stored.OrgID, stored.ProjectID, stored.KeyUsage, stored.IsReserved = current.OrgID, current.ProjectID, current.KeyUsage, current.IsReserved
	stored.CreatedAt, stored.UpdatedAt = current.CreatedAt, (*Fake)(s).tick()
	s.state.keys[key.ID] = stored
	return nil
}

func (s *fakeKeys) remove(id uuid.UUID) bool {
	key, ok := s.state.keys[id]
	if !ok {
		return false
	}
	if key.Internal != nil {
		s.state.keyVersions = slices.DeleteFunc(s.state.keyVersions, func(v *models.KeyVersion) bool {
			return v.InternalKmsID == key.Internal.ID
		})
	}
	delete(s.state.keys, id)
	return true
}

func (s *fakeKeys) Delete(_ context.Context, id uuid.UUID) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.remove(id)
	return nil
}

func (s *fakeKeys) DeleteMany(_ context.Context, ids []uuid.UUID) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	count := 0
	for _, id := range ids {
		if s.remove(id) {
			count++
		}
	}
	return count, nil
}

type fakeKeyVersions Fake

func (s *fakeKeyVersions) Insert(_ context.Context, version *models.KeyVersion) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.state.keyVersions = append(s.state.keyVersions, cloneVersion(version))
	return nil
}

func (s *fakeKeyVersions) ListByInternalKmsID(_ context.Context, internalKmsID uuid.UUID) ([]*models.KeyVersion, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var versions []*models.KeyVersion
	for _, v := range s.state.keyVersions {
		if v.InternalKmsID == internalKmsID {
			versions = append(versions, cloneVersion(v))
		}
	}
	return versions, nil
}
