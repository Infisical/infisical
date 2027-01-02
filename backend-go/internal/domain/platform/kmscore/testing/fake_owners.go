package kmscoretest

import (
	"context"
	"errors"
	"slices"
	"sort"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
)

type fakeOrgKeys Fake

func (s *fakeOrgKeys) Find(_ context.Context, orgID uuid.UUID) (*models.OrganizationKey, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if o, ok := s.state.orgs[orgID]; ok {
		return cloneOrgKey(o.key), nil
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.OrganizationKeyStore
}

func (s *fakeOrgKeys) ClaimKmsKey(_ context.Context, key *models.OrganizationKey) (bool, error) {
	if key.KmsKeyID == nil {
		return false, errors.New("the organization key has no kmsDefaultKeyId to claim")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	o, ok := s.state.orgs[key.OrgID]
	if !ok || o.key.KmsKeyID != nil {
		return false, nil
	}
	id := *key.KmsKeyID
	o.key.KmsKeyID = &id
	return true, nil
}

func (s *fakeOrgKeys) ClaimDataKey(_ context.Context, key *models.OrganizationKey) (bool, error) {
	if key.EncryptedDataKey == nil {
		return false, errors.New("the organization key has no kmsEncryptedDataKey to claim")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	o, ok := s.state.orgs[key.OrgID]
	if !ok || o.key.EncryptedDataKey != nil {
		return false, nil
	}
	o.key.EncryptedDataKey = slices.Clone(key.EncryptedDataKey)
	return true, nil
}

func (s *fakeOrgKeys) ReferencesKey(_ context.Context, kmsKeyID uuid.UUID) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, o := range s.state.orgs {
		if o.key.KmsKeyID != nil && *o.key.KmsKeyID == kmsKeyID {
			return true, nil
		}
	}
	return false, nil
}

func (s *fakeOrgKeys) IsOrganization(_ context.Context, id string) (bool, error) {
	orgID, err := uuid.Parse(id)
	if err != nil {
		return false, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.state.orgs[orgID]
	return ok, nil
}

type fakeProjectKeys Fake

func (s *fakeProjectKeys) Find(_ context.Context, projectID string) (*models.ProjectKey, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p, ok := s.state.projects[projectID]; ok && !p.pendingDeletion {
		return cloneProjectKey(p.key), nil
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.ProjectKeyStore
}

func (s *fakeProjectKeys) ClaimKmsKey(_ context.Context, key *models.ProjectKey) (bool, error) {
	if key.KmsKeyID == nil {
		return false, errors.New("the project key has no kmsSecretManagerKeyId to claim")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.state.projects[key.ProjectID]
	if !ok || p.key.KmsKeyID != nil {
		return false, nil
	}
	id := *key.KmsKeyID
	p.key.KmsKeyID = &id
	return true, nil
}

func (s *fakeProjectKeys) ClaimDataKey(_ context.Context, key *models.ProjectKey) (bool, error) {
	if key.EncryptedDataKey == nil {
		return false, errors.New("the project key has no kmsSecretManagerEncryptedDataKey to claim")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.state.projects[key.ProjectID]
	if !ok || p.key.EncryptedDataKey != nil {
		return false, nil
	}
	p.key.EncryptedDataKey = slices.Clone(key.EncryptedDataKey)
	return true, nil
}

func (s *fakeProjectKeys) ClaimCertificateKey(_ context.Context, key *models.ProjectKey) (bool, error) {
	if key.CertificateKmsKeyID == nil {
		return false, errors.New("the project key has no kmsCertificateKeyId to claim")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.state.projects[key.ProjectID]
	if !ok || p.key.CertificateKmsKeyID != nil {
		return false, nil
	}
	id := *key.CertificateKmsKeyID
	p.key.CertificateKmsKeyID = &id
	return true, nil
}

func (s *fakeProjectKeys) write(p *fakeProject, key *models.ProjectKey) {
	updated := cloneProjectKey(*key)
	p.key.KmsKeyID, p.key.EncryptedDataKey = updated.KmsKeyID, updated.EncryptedDataKey
}

func (s *fakeProjectKeys) SwitchKey(_ context.Context, key *models.ProjectKey, expectedKmsKeyID uuid.UUID) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.state.projects[key.ProjectID]
	if !ok || p.key.KmsKeyID == nil || *p.key.KmsKeyID != expectedKmsKeyID {
		return false, nil
	}
	s.write(p, key)
	return true, nil
}

func (s *fakeProjectKeys) Save(_ context.Context, key *models.ProjectKey) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p, ok := s.state.projects[key.ProjectID]; ok {
		s.write(p, key)
	}
	return nil
}

func (s *fakeProjectKeys) ReferencesKey(_ context.Context, kmsKeyID uuid.UUID) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, p := range s.state.projects {
		if (p.key.KmsKeyID != nil && *p.key.KmsKeyID == kmsKeyID) ||
			(p.key.CertificateKmsKeyID != nil && *p.key.CertificateKmsKeyID == kmsKeyID) {
			return true, nil
		}
	}
	return false, nil
}

func (s *fakeProjectKeys) FindWrappedDataKeys(_ context.Context, kmsKeyID uuid.UUID) ([][]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var dataKeys [][]byte
	for _, p := range s.state.projects {
		if p.key.KmsKeyID != nil && *p.key.KmsKeyID == kmsKeyID && p.key.EncryptedDataKey != nil {
			dataKeys = append(dataKeys, slices.Clone(p.key.EncryptedDataKey))
		}
	}
	return dataKeys, nil
}

func (s *fakeProjectKeys) FindOrgIDIncludingPendingDeletion(_ context.Context, projectID string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p, ok := s.state.projects[projectID]; ok {
		return p.key.OrgID.String(), nil
	}
	return "", nil
}

type fakeRootConfigs Fake

func (s *fakeRootConfigs) FindByID(_ context.Context, id uuid.UUID) (*models.RootKeyConfig, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if c, ok := s.state.rootConfigs[id]; ok {
		return c.Clone(), nil
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.RootKeyConfigStore
}

func (s *fakeRootConfigs) FindAll(_ context.Context) ([]*models.RootKeyConfig, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var configs []*models.RootKeyConfig
	for _, c := range s.state.rootConfigs {
		configs = append(configs, c.Clone())
	}
	sort.Slice(configs, func(i, j int) bool { return configs[i].CreatedAt.Before(configs[j].CreatedAt) })
	return configs, nil
}

func (s *fakeRootConfigs) Insert(_ context.Context, config *models.RootKeyConfig) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.state.rootConfigs[config.ID]; ok {
		return errors.New("duplicate key value violates unique constraint \"kms_root_config_pkey\"")
	}
	stored := config.Clone()
	now := (*Fake)(s).tick()
	stored.CreatedAt, stored.UpdatedAt = now, now
	// Insert writes no lastResolvedAt column.
	stored.LastResolvedAt = nil
	s.state.rootConfigs[config.ID] = stored
	return nil
}

func (s *fakeRootConfigs) Save(_ context.Context, config *models.RootKeyConfig) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	current, ok := s.state.rootConfigs[config.ID]
	if !ok {
		return nil
	}
	stored := config.Clone()
	stored.CreatedAt, stored.UpdatedAt = current.CreatedAt, (*Fake)(s).tick()
	s.state.rootConfigs[config.ID] = stored
	return nil
}

func (s *fakeRootConfigs) Delete(_ context.Context, id uuid.UUID) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.state.rootConfigs[id]
	delete(s.state.rootConfigs, id)
	return ok, nil
}

func (s *fakeRootConfigs) DeleteAllStaged(_ context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, c := range s.state.rootConfigs {
		if c.ActivatedAt == nil && id != models.RootConfigID {
			delete(s.state.rootConfigs, id)
		}
	}
	return nil
}

type fakeKekHistory Fake

func (s *fakeKekHistory) newestFirst() []*models.KekHistoryEntry {
	entries := slices.Clone(s.state.kekHistory)
	sort.SliceStable(entries, func(i, j int) bool { return entries[i].ActivatedAt.After(entries[j].ActivatedAt) })
	return entries
}

func (s *fakeKekHistory) FindPage(_ context.Context, offset, limit int) ([]*models.KekHistoryEntry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	entries := s.newestFirst()
	start := min(offset, len(entries))
	var page []*models.KekHistoryEntry
	for _, e := range entries[start:min(start+limit, len(entries))] {
		page = append(page, cloneHistory(e))
	}
	return page, nil
}

func (s *fakeKekHistory) Count(_ context.Context) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.state.kekHistory), nil
}

func (s *fakeKekHistory) FindActiveByLabel(_ context.Context, kekLabel string) (*models.KekHistoryEntry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, e := range s.state.kekHistory {
		if e.KekLabel == kekLabel && e.RetiredAt == nil {
			return cloneHistory(e), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.KekHistoryStore
}

func (s *fakeKekHistory) FindCurrent(_ context.Context) (*models.KekHistoryEntry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, e := range s.newestFirst() {
		if e.SupersededAt == nil {
			return cloneHistory(e), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.KekHistoryStore
}

func (s *fakeKekHistory) Insert(_ context.Context, entry *models.KekHistoryEntry) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	stored := cloneHistory(entry)
	now := (*Fake)(s).tick()
	stored.CreatedAt, stored.UpdatedAt = now, now
	// Insert writes neither supersededAt nor retiredAt.
	stored.SupersededAt, stored.RetiredAt = nil, nil
	s.state.kekHistory = append(s.state.kekHistory, stored)
	return nil
}

func (s *fakeKekHistory) Save(_ context.Context, entry *models.KekHistoryEntry) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, e := range s.state.kekHistory {
		if e.ID == entry.ID {
			e.SupersededAt, e.RetiredAt = entry.SupersededAt, entry.RetiredAt
		}
	}
	return nil
}

func (s *fakeKekHistory) UpdateNameByLabel(_ context.Context, kekLabel string, kekName *string) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	count := 0
	for _, e := range s.state.kekHistory {
		if e.KekLabel == kekLabel {
			e.KekName = kekName
			count++
		}
	}
	return count, nil
}

type fakeLegacyKeys Fake

func (s *fakeLegacyKeys) Find(_ context.Context) (*models.LegacyEncryptionKey, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.legacyKey == nil {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.LegacyKeyStore
	}
	key := *s.state.legacyKey
	return &key, nil
}

func (s *fakeLegacyKeys) Insert(_ context.Context, key *models.LegacyEncryptionKey) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.legacyKey == nil {
		stored := *key
		s.state.legacyKey = &stored
	}
	return nil
}

type fakeLocks Fake

func (l *fakeLocks) record(name string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.Locked = append(l.Locked, name)
	return nil
}

func (l *fakeLocks) RootKey(context.Context) error { return l.record("root-key") }
func (l *fakeLocks) OrgKey(_ context.Context, orgID uuid.UUID) error {
	return l.record("kms-org-key:" + orgID.String())
}
func (l *fakeLocks) OrgDataKey(_ context.Context, orgID uuid.UUID) error {
	return l.record("kms-org-data-key:" + orgID.String())
}
func (l *fakeLocks) ProjectKey(_ context.Context, projectID string) error {
	return l.record("kms-project-key:" + projectID)
}
func (l *fakeLocks) ProjectDataKey(_ context.Context, projectID string) error {
	return l.record("kms-project-data-key:" + projectID)
}
