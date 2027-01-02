// Package appconnectiontest holds the in-memory doubles of the app connection stores and the
// contract both they and the Postgres stores must pass.
package appconnectiontest

import (
	"bytes"
	"context"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// FakeProject is a project row as the fake joins it.
type FakeProject struct {
	ID, Name, Type, Slug string
	OrgID                uuid.UUID
	// PendingDeletion hides the project's connections from the list and the org count.
	PendingDeletion bool
}

// FakeStore is store.Store in memory. Seed the rows it joins (projects, sub-orgs, rotations,
// GitHub Apps) the way the tables would hold them, so it filters as the queries do.
type FakeStore struct {
	mu          sync.Mutex
	connections map[uuid.UUID]models.Record
	gitHubLinks map[uuid.UUID]uuid.UUID

	Projects map[string]FakeProject
	// RootOrgs maps a sub-org to its root org.
	RootOrgs   map[uuid.UUID]uuid.UUID
	Rotations  map[uuid.UUID]models.RotationSummary
	GitHubApps map[uuid.UUID]bool
	// DeleteBlocker, when set for a connection, is the refusal Delete answers, as a foreign key would.
	DeleteBlocker map[uuid.UUID]string
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{
		connections: map[uuid.UUID]models.Record{}, gitHubLinks: map[uuid.UUID]uuid.UUID{},
		Projects: map[string]FakeProject{}, RootOrgs: map[uuid.UUID]uuid.UUID{},
		Rotations: map[uuid.UUID]models.RotationSummary{}, GitHubApps: map[uuid.UUID]bool{},
		DeleteBlocker: map[uuid.UUID]string{},
	}
}

// Snapshot is the hook pgtx.NewInMemoryRunner takes: it restores the rows when a transaction fails.
func (f *FakeStore) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	connections, links := make(map[uuid.UUID]models.Record, len(f.connections)), make(map[uuid.UUID]uuid.UUID, len(f.gitHubLinks))
	for id, rec := range f.connections {
		connections[id] = rec
	}
	for id, app := range f.gitHubLinks {
		links[id] = app
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.connections, f.gitHubLinks = connections, links
	}
}

// Len is how many connections are stored, for tests asserting a refusal changed nothing.
func (f *FakeStore) Len() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.connections)
}

// GitHubAppOf is the app a connection is linked to, if any.
func (f *FakeStore) GitHubAppOf(connectionID uuid.UUID) (uuid.UUID, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	id, ok := f.gitHubLinks[connectionID]
	return id, ok
}

func (f *FakeStore) filter(keep func(models.Record) bool) []*models.AppConnection {
	var found []*models.AppConnection
	for _, rec := range f.connections {
		if keep(rec) {
			found = append(found, models.Restore(rec))
		}
	}
	slices.SortFunc(found, func(a, b *models.AppConnection) int {
		idA, idB := a.ID(), b.ID()
		return bytes.Compare(idA[:], idB[:])
	})
	return found
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID, _ pgtx.ReadFrom) (*models.AppConnection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.connections[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return models.Restore(rec), nil
}

func (f *FakeStore) FindByIDs(_ context.Context, ids []uuid.UUID, filter store.Filter) ([]*models.AppConnection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.filter(func(rec models.Record) bool {
		return slices.Contains(ids, rec.ID) && (filter.OrgID == uuid.Nil || rec.OrgID == filter.OrgID) &&
			(filter.Provider == "" || rec.App == filter.Provider)
	}), nil
}

func (f *FakeStore) FindByName(_ context.Context, name string, orgID uuid.UUID, projectID string) (*models.AppConnection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	found := f.filter(func(rec models.Record) bool {
		if rec.Name != name {
			return false
		}
		if projectID != "" {
			return rec.ProjectID == projectID
		}
		return rec.OrgID == orgID && rec.ProjectID == ""
	})
	if len(found) == 0 {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return found[0], nil
}

func (f *FakeStore) ListByProvider(_ context.Context, provider models.Provider, scope store.ListScope) ([]*models.AppConnection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.filter(func(rec models.Record) bool {
		if rec.App != provider {
			return false
		}
		if scope.ProjectID != "" {
			return rec.ProjectID == scope.ProjectID
		}
		return rec.OrgID == scope.OrgID && rec.ProjectID == ""
	}), nil
}

func (f *FakeStore) ListWithDetails(_ context.Context, scope store.ListScope, provider models.Provider) ([]models.Listing, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	connections := f.filter(func(rec models.Record) bool {
		if provider != "" && rec.App != provider {
			return false
		}
		if f.Projects[rec.ProjectID].PendingDeletion {
			return false
		}
		if scope.ProjectID != "" {
			return rec.ProjectID == scope.ProjectID
		}
		return rec.OrgID == scope.OrgID
	})
	listings := make([]models.Listing, len(connections))
	for i, connection := range connections {
		listings[i] = models.Listing{Connection: connection}
		if rotation, ok := f.Rotations[connection.ID()]; ok {
			listings[i].Rotation = &rotation
		}
		if connection.ProjectID() != "" {
			project := f.Projects[connection.ProjectID()]
			listings[i].Project = &models.ProjectSummary{ID: connection.ProjectID(), Name: project.Name, Type: project.Type, Slug: project.Slug}
		}
	}
	return listings, nil
}

func (f *FakeStore) nameTaken(rec models.Record) bool {
	for _, other := range f.connections {
		if other.ID != rec.ID && other.Name == rec.Name && other.OrgID == rec.OrgID && other.ProjectID == rec.ProjectID {
			return true
		}
	}
	return false
}

func (f *FakeStore) Insert(_ context.Context, connection *models.AppConnection) (*models.AppConnection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := connection.Record()
	if f.nameTaken(rec) {
		return nil, errutil.BadRequest(`An App Connection with the name "%s" already exists`, rec.Name)
	}
	rec.CreatedAt = time.Now().UTC()
	rec.UpdatedAt = rec.CreatedAt
	f.connections[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) Save(_ context.Context, connection *models.AppConnection, ifCredentials []byte) (*models.AppConnection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	next := connection.Record()
	stored, ok := f.connections[next.ID]
	if !ok || (ifCredentials != nil && !bytes.Equal(stored.EncryptedCredentials, ifCredentials)) {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	if connection.Changed(models.FieldName) {
		stored.Name = next.Name
	}
	if connection.Changed(models.FieldDescription) {
		stored.Description = next.Description
	}
	if connection.Changed(models.FieldEncryptedCredentials) {
		stored.EncryptedCredentials = next.EncryptedCredentials
	}
	if connection.Changed(models.FieldEncryptedConfiguration) {
		stored.EncryptedConfiguration = next.EncryptedConfiguration
	}
	if connection.Changed(models.FieldGatewayID) {
		stored.GatewayID = next.GatewayID
	}
	if connection.Changed(models.FieldGatewayPoolID) {
		stored.GatewayPoolID = next.GatewayPoolID
	}
	if connection.Changed(models.FieldIsPlatformManagedCredentials) {
		stored.IsPlatformManagedCredentials = next.IsPlatformManagedCredentials
	}
	if connection.Changed(models.FieldIsAutoRotationEnabled) {
		stored.IsAutoRotationEnabled = next.IsAutoRotationEnabled
	}
	if f.nameTaken(stored) {
		return nil, errutil.BadRequest(`An App Connection with the name "%s" already exists`, stored.Name)
	}
	stored.UpdatedAt = time.Now().UTC()
	f.connections[stored.ID] = stored
	return models.Restore(stored), nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) (*models.AppConnection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.connections[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	if blocker, blocked := f.DeleteBlocker[id]; blocked {
		return nil, errutil.BadRequest("%s", blocker)
	}
	delete(f.connections, id)
	delete(f.gitHubLinks, id)
	return models.Restore(rec), nil
}

func (f *FakeStore) LockForUpdate(context.Context, uuid.UUID) error { return nil }

func (f *FakeStore) LockExistingForKeyShare(_ context.Context, ids []uuid.UUID) ([]uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var existing []uuid.UUID
	for _, id := range ids {
		if _, ok := f.connections[id]; ok {
			existing = append(existing, id)
		}
	}
	slices.SortFunc(existing, func(a, b uuid.UUID) int { return bytes.Compare(a[:], b[:]) })
	return existing, nil
}

func onGateway(rec models.Record, target store.GatewayTarget) bool {
	if target.GatewayID != uuid.Nil {
		return rec.GatewayID != nil && *rec.GatewayID == target.GatewayID
	}
	return rec.GatewayPoolID != nil && *rec.GatewayPoolID == target.GatewayPoolID
}

func (f *FakeStore) ListByGateway(_ context.Context, target store.GatewayTarget) ([]models.GatewayConnection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var connections []models.GatewayConnection
	for _, c := range f.filter(func(rec models.Record) bool { return onGateway(rec, target) }) {
		connections = append(connections, models.GatewayConnection{
			ID: c.ID(), Name: c.Name(), App: c.Provider(), ProjectID: c.ProjectID(), ProjectName: f.Projects[c.ProjectID()].Name,
		})
	}
	return connections, nil
}

func (f *FakeStore) CountByGateway(_ context.Context, target store.GatewayTarget) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.filter(func(rec models.Record) bool { return onGateway(rec, target) })), nil
}

func (f *FakeStore) CountInOrgTree(_ context.Context, rootOrgID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.filter(func(rec models.Record) bool {
		inTree := rec.OrgID == rootOrgID || f.RootOrgs[rec.OrgID] == rootOrgID
		return inTree && !f.Projects[rec.ProjectID].PendingDeletion
	})), nil
}

func (f *FakeStore) CountByProject(_ context.Context, projectID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.filter(func(rec models.Record) bool { return rec.ProjectID == projectID })), nil
}

func (f *FakeStore) LinkGitHubApp(_ context.Context, connectionID uuid.UUID, gitHubAppID *uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if gitHubAppID == nil {
		delete(f.gitHubLinks, connectionID)
		return nil
	}
	if !f.GitHubApps[*gitHubAppID] {
		return errutil.BadRequest("The selected GitHub App no longer exists. Please try again.")
	}
	f.gitHubLinks[connectionID] = *gitHubAppID
	return nil
}

func (f *FakeStore) CountConnectionsPerGitHubApp(_ context.Context, orgID uuid.UUID) (map[uuid.UUID]int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	counts := map[uuid.UUID]int{uuid.Nil: 0}
	for id, rec := range f.connections {
		if rec.OrgID != orgID {
			continue
		}
		if app, linked := f.gitHubLinks[id]; linked {
			counts[app]++
		} else if rec.App == models.ProviderGitHub && rec.Method == "github-app" {
			counts[uuid.Nil]++
		}
	}
	return counts, nil
}

// FakeUsageStore is store.UsageStore in memory, keyed by connection ID.
type FakeUsageStore struct {
	DevicePostureTemplates     map[uuid.UUID][]string
	ExternalCAs                map[uuid.UUID]bool
	PendingCertificateRequests map[uuid.UUID][]string
	UnrevokedHoneyTokens       map[uuid.UUID]int
}

var _ store.UsageStore = (*FakeUsageStore)(nil)

func NewFakeUsageStore() *FakeUsageStore {
	return &FakeUsageStore{
		DevicePostureTemplates: map[uuid.UUID][]string{}, ExternalCAs: map[uuid.UUID]bool{},
		PendingCertificateRequests: map[uuid.UUID][]string{}, UnrevokedHoneyTokens: map[uuid.UUID]int{},
	}
}

func (f *FakeUsageStore) FindDevicePostureTemplateNames(_ context.Context, id uuid.UUID) ([]string, error) {
	return f.DevicePostureTemplates[id], nil
}

func (f *FakeUsageStore) HasExternalCAValidatingThrough(_ context.Context, id uuid.UUID) (bool, error) {
	return f.ExternalCAs[id], nil
}

func (f *FakeUsageStore) FindPendingCertificateRequestIDsValidatingThrough(_ context.Context, id uuid.UUID, limit int) ([]string, error) {
	ids := f.PendingCertificateRequests[id]
	if len(ids) > limit {
		ids = ids[:limit]
	}
	return ids, nil
}

func (f *FakeUsageStore) CountUnrevokedHoneyTokens(_ context.Context, id uuid.UUID) (int, error) {
	return f.UnrevokedHoneyTokens[id], nil
}
