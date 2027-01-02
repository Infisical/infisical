// Package workflowintegrationtest holds the in-memory store and the contract every store must pass.
package workflowintegrationtest

import (
	"context"
	"slices"
	"sync"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Fake keeps integrations in creation order.
type Fake struct {
	mu           sync.Mutex
	integrations []*models.WorkflowIntegration
	rootOf       map[string]string
}

func NewFake() *Fake { return &Fake{rootOf: map[string]string{}} }

var _ store.Store = (*Fake)(nil)

// SetRootOrg makes orgID a sub-organization of rootOrgID for CountInOrgTreeOf.
func (f *Fake) SetRootOrg(orgID, rootOrgID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rootOf[orgID] = rootOrgID
}

// Snapshot returns a function restoring the store to its state now, for pgtx.NewInMemoryRunner.
func (f *Fake) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := slices.Clone(f.integrations)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.integrations = saved
	}
}

func (f *Fake) root(orgID string) string {
	if root, ok := f.rootOf[orgID]; ok {
		return root
	}
	return orgID
}

func (f *Fake) filter(keep func(rec models.Record) bool) []*models.WorkflowIntegration {
	f.mu.Lock()
	defer f.mu.Unlock()
	matches := []*models.WorkflowIntegration{}
	for _, integration := range f.integrations {
		if rec := integration.Record(); keep(rec) {
			matches = append(matches, models.Restore(rec))
		}
	}
	return matches
}

func (f *Fake) FindByID(_ context.Context, id string, _ pgtx.ReadFrom) (*models.WorkflowIntegration, error) {
	matches := f.filter(func(rec models.Record) bool { return rec.ID == id })
	if len(matches) == 0 {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return matches[0], nil
}

func (f *Fake) FindByIDForUpdate(ctx context.Context, id string) (*models.WorkflowIntegration, error) {
	return f.FindByID(ctx, id, pgtx.Primary)
}

func (f *Fake) ListByOrg(_ context.Context, orgID string, filter store.Filter) ([]*models.WorkflowIntegration, error) {
	return f.filter(func(rec models.Record) bool {
		return rec.OrgID == orgID && (filter.Provider == "" || rec.Provider == filter.Provider) &&
			(filter.Status == "" || rec.Status == filter.Status)
	}), nil
}

func (f *Fake) ListByIDs(_ context.Context, ids []string) ([]*models.WorkflowIntegration, error) {
	return f.filter(func(rec models.Record) bool { return slices.Contains(ids, rec.ID) }), nil
}

func (f *Fake) CountInOrgTreeOf(_ context.Context, orgID string, _ pgtx.ReadFrom) (int, error) {
	return len(f.filter(func(rec models.Record) bool { return f.root(rec.OrgID) == f.root(orgID) })), nil
}

func (f *Fake) ListMicrosoftTeamsByTenantID(_ context.Context, tenantID string, _ pgtx.ReadFrom) ([]*models.WorkflowIntegration, error) {
	return f.filter(func(rec models.Record) bool {
		return rec.Provider == models.ProviderMicrosoftTeams && rec.MicrosoftTeams.TenantID == tenantID
	}), nil
}

func (f *Fake) ListSlackWithSlashCommandsByTeamID(_ context.Context, teamID string) ([]*models.WorkflowIntegration, error) {
	return f.filter(func(rec models.Record) bool {
		return rec.Provider == models.ProviderSlack && rec.Slack.TeamID == teamID && rec.Slack.SlashCommandsEnabled
	}), nil
}

func (f *Fake) slugTaken(rec models.Record) bool {
	for _, other := range f.integrations {
		if other.ID() != rec.ID && other.OrgID() == rec.OrgID && other.Slug() == rec.Slug {
			return true
		}
	}
	return false
}

func (f *Fake) Create(_ context.Context, integration *models.WorkflowIntegration) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := integration.Record()
	if f.slugTaken(rec) {
		return errutil.Conflict("%s", store.SlugConflictMessage(rec.Slug))
	}
	f.integrations = append(f.integrations, models.Restore(rec))
	return nil
}

func (f *Fake) Save(_ context.Context, integration *models.WorkflowIntegration) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := integration.Record()
	if f.slugTaken(rec) {
		return errutil.Conflict("%s", store.SlugConflictMessage(rec.Slug))
	}
	for i, existing := range f.integrations {
		if existing.ID() == rec.ID {
			f.integrations = slices.Clone(f.integrations)
			f.integrations[i] = models.Restore(rec)
		}
	}
	return nil
}

func (f *Fake) Delete(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.integrations = slices.DeleteFunc(slices.Clone(f.integrations), func(existing *models.WorkflowIntegration) bool { return existing.ID() == id })
	return nil
}
