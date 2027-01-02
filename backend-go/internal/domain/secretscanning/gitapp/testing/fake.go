// Package gitapptest holds the in-memory store and the store contract for legacy Secret Scanning.
package gitapptest

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/gitapp/models"
	"github.com/infisical/api/internal/domain/secretscanning/gitapp/store"
)

type FakeStore struct {
	mu            sync.Mutex
	risks         []models.Risk
	installations map[uuid.UUID]bool
	sessions      map[uuid.UUID]models.InstallSession
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{installations: map[uuid.UUID]bool{}, sessions: map[uuid.UUID]models.InstallSession{}}
}

// Seeder creates the rows the store only reads; the scanner and the GitHub App write them.
type Seeder interface {
	Risk(ctx context.Context, r models.Risk) (uuid.UUID, error)
	Installation(ctx context.Context, orgID uuid.UUID) error
}

func (f *FakeStore) Risk(_ context.Context, r models.Risk) (uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r.ID = uuid.New()
	if r.CreatedAt.IsZero() {
		r.CreatedAt = time.Now()
	}
	r.UpdatedAt = r.CreatedAt
	if r.IsResolved == nil {
		r.IsResolved = new(false)
	}
	if r.IsFalsePositive == nil {
		r.IsFalsePositive = new(false)
	}
	f.risks = append(f.risks, r)
	return r.ID, nil
}

func (f *FakeStore) Installation(_ context.Context, orgID uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.installations[orgID] = true
	return nil
}

func (f *FakeStore) orgRisks(orgID uuid.UUID, keep func(models.Risk) bool) []models.Risk {
	var out []models.Risk
	for _, r := range f.risks {
		if r.OrgID == orgID && keep(r) {
			out = append(out, r)
		}
	}
	return out
}

func (f *FakeStore) ListRisks(_ context.Context, orgID uuid.UUID, filter models.RiskFilter) ([]models.Risk, error) {
	if filter.OrderBy == models.OrderByName {
		return nil, errors.New(`column "name" does not exist`)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	isResolved := filter.ResolvedStatus.IsResolvedFilter()
	risks := f.orgRisks(orgID, func(r models.Risk) bool {
		if filter.RepositoryNames != nil && (r.RepositoryFullName == nil || !slices.Contains(filter.RepositoryNames, *r.RepositoryFullName)) {
			return false
		}
		return isResolved == nil || (r.IsResolved != nil && *r.IsResolved == *isResolved)
	})
	slices.SortStableFunc(risks, func(a, b models.Risk) int {
		if filter.Descending {
			return b.CreatedAt.Compare(a.CreatedAt)
		}
		return a.CreatedAt.Compare(b.CreatedAt)
	})
	risks = risks[min(filter.Offset, len(risks)):]
	risks = risks[:min(filter.Limit, len(risks))]
	return append([]models.Risk{}, risks...), nil
}

func (f *FakeStore) CountRisks(_ context.Context, orgID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.orgRisks(orgID, func(models.Risk) bool { return true })), nil
}

func (f *FakeStore) ListRiskRepositories(_ context.Context, orgID uuid.UUID) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	repos := []string{}
	for _, r := range f.orgRisks(orgID, func(r models.Risk) bool { return r.RepositoryFullName != nil }) {
		if !slices.Contains(repos, *r.RepositoryFullName) {
			repos = append(repos, *r.RepositoryFullName)
		}
	}
	return repos, nil
}

func (f *FakeStore) ListAllRisks(_ context.Context, orgID uuid.UUID) ([]models.Risk, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	risks := append([]models.Risk{}, f.orgRisks(orgID, func(models.Risk) bool { return true })...)
	slices.SortStableFunc(risks, func(a, b models.Risk) int { return b.CreatedAt.Compare(a.CreatedAt) })
	return risks, nil
}

func (f *FakeStore) FindRisk(_ context.Context, id uuid.UUID) (*models.Risk, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.risks {
		if r.ID == id {
			return &r, nil
		}
	}
	return nil, nil
}

func (f *FakeStore) UpdateRiskStatus(_ context.Context, id uuid.UUID, status models.RiskStatus, isResolved bool) (*models.Risk, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.risks {
		if f.risks[i].ID == id {
			f.risks[i].Status = new(string(status))
			f.risks[i].IsResolved = new(isResolved)
			f.risks[i].UpdatedAt = time.Now()
			r := f.risks[i]
			return &r, nil
		}
	}
	return nil, nil
}

func (f *FakeStore) HasInstallation(_ context.Context, orgID uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.installations[orgID], nil
}

func (f *FakeStore) UpsertInstallSession(_ context.Context, s models.InstallSession) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for org, existing := range f.sessions {
		if existing.SessionID == s.SessionID && org != s.OrgID {
			return errors.New("duplicate sessionId")
		}
	}
	f.sessions[s.OrgID] = s
	return nil
}

func (f *FakeStore) FindInstallSession(_ context.Context, sessionID string) (*models.InstallSession, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, s := range f.sessions {
		if s.SessionID == sessionID {
			return &s, nil
		}
	}
	return nil, nil
}

func (f *FakeStore) HasSession(orgID uuid.UUID) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.sessions[orgID]
	return ok
}
