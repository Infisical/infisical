// Package kmiptest holds the in-memory KMIP store and the contract every store must meet.
package kmiptest

import (
	"context"
	"slices"
	"sort"
	"strings"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmip/models"
	"github.com/infisical/api/internal/domain/kms/kmip/store"
)

// FakeStore is an in-memory store.Store.
type FakeStore struct {
	mu                 sync.Mutex
	projectOrgs        map[string]uuid.UUID
	clients            map[uuid.UUID]models.Client
	clientCertificates []models.ClientCertificate
	orgConfigs         map[uuid.UUID]models.OrgConfig
	serverCertificates []models.ServerCertificate
}

func NewFakeStore() *FakeStore {
	return &FakeStore{
		projectOrgs: map[string]uuid.UUID{},
		clients:     map[uuid.UUID]models.Client{},
		orgConfigs:  map[uuid.UUID]models.OrgConfig{},
	}
}

// AddProject records which organization owns a project, which Postgres reads from the projects table.
func (f *FakeStore) AddProject(projectID string, orgID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.projectOrgs[projectID] = orgID
}

// Snapshot captures the store's state and returns a function that restores it, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	clients := make(map[uuid.UUID]models.Client, len(f.clients))
	for id, c := range f.clients {
		clients[id] = c
	}
	orgConfigs := make(map[uuid.UUID]models.OrgConfig, len(f.orgConfigs))
	for id, c := range f.orgConfigs {
		orgConfigs[id] = c
	}
	clientCertificates := slices.Clone(f.clientCertificates)
	serverCertificates := slices.Clone(f.serverCertificates)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.clients, f.orgConfigs = clients, orgConfigs
		f.clientCertificates, f.serverCertificates = clientCertificates, serverCertificates
	}
}

// ClientCertificateCount and ServerCertificateCount let tests assert nothing was issued.
func (f *FakeStore) ClientCertificateCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.clientCertificates)
}

func (f *FakeStore) ServerCertificateCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.serverCertificates)
}

func copyClient(c models.Client) *models.Client {
	c.Permissions = slices.Clone(c.Permissions)
	if c.Description != nil {
		description := *c.Description
		c.Description = &description
	}
	return &c
}

func (f *FakeStore) CreateClient(_ context.Context, client *models.Client) (*models.Client, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	created := *copyClient(*client)
	created.ID = uuid.New()
	if created.Permissions == nil {
		created.Permissions = []models.Permission{}
	}
	f.clients[created.ID] = created
	return copyClient(created), nil
}

func (f *FakeStore) FindClient(_ context.Context, id uuid.UUID) (*models.Client, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	client, ok := f.clients[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return copyClient(client), nil
}

func (f *FakeStore) FindClientInProject(_ context.Context, projectID string, id uuid.UUID) (*models.ClientInOrg, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	client, ok := f.clients[id]
	orgID, known := f.projectOrgs[projectID]
	if !ok || !known || client.ProjectID != projectID {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return &models.ClientInOrg{Client: *copyClient(client), OrgID: orgID}, nil
}

func (f *FakeStore) ListClients(_ context.Context, query models.ClientListQuery) ([]*models.Client, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var matched []*models.Client
	for _, client := range f.clients {
		if client.ProjectID != query.ProjectID {
			continue
		}
		if query.Search != "" && !strings.Contains(strings.ToLower(client.Name), strings.ToLower(query.Search)) {
			continue
		}
		matched = append(matched, copyClient(client))
	}
	sort.Slice(matched, func(i, j int) bool {
		if query.Descending {
			return matched[i].Name > matched[j].Name
		}
		return matched[i].Name < matched[j].Name
	})
	total := len(matched)
	if query.Limit > 0 {
		start := min(query.Offset, total)
		matched = matched[start:min(start+query.Limit, total)]
	}
	if matched == nil {
		matched = []*models.Client{}
	}
	return matched, total, nil
}

func (f *FakeStore) UpdateClient(_ context.Context, id uuid.UUID, changes store.ClientChanges) (*models.Client, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	client, ok := f.clients[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	client.Name = changes.Name
	client.Permissions = slices.Clone(changes.Permissions)
	if changes.Description != nil {
		description := *changes.Description
		client.Description = &description
	}
	f.clients[id] = client
	return copyClient(client), nil
}

func (f *FakeStore) DeleteClient(_ context.Context, id uuid.UUID) (*models.Client, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	client, ok := f.clients[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	delete(f.clients, id)
	// kmip_client_certificates cascades on its client.
	f.clientCertificates = slices.DeleteFunc(f.clientCertificates, func(c models.ClientCertificate) bool { return c.ClientID == id })
	return copyClient(client), nil
}

func (f *FakeStore) CreateClientCertificate(_ context.Context, certificate *models.ClientCertificate) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	created := *certificate
	created.ID = uuid.New()
	f.clientCertificates = append(f.clientCertificates, created)
	return nil
}

func (f *FakeStore) FindClientCertificateBySerials(_ context.Context, serialNumbers []string) (*models.ClientCertificate, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, certificate := range f.clientCertificates {
		if slices.Contains(serialNumbers, certificate.SerialNumber) {
			return &certificate, nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
}

func (f *FakeStore) LockOrgInit(context.Context, uuid.UUID) error { return nil }

func (f *FakeStore) FindOrgConfig(_ context.Context, orgID uuid.UUID) (*models.OrgConfig, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	config, ok := f.orgConfigs[orgID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return &config, nil
}

func (f *FakeStore) CreateOrgConfig(_ context.Context, config *models.OrgConfig) (*models.OrgConfig, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	created := *config
	created.ID = uuid.New()
	f.orgConfigs[created.OrgID] = created
	return &created, nil
}

func (f *FakeStore) CreateServerCertificate(_ context.Context, certificate *models.ServerCertificate) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	created := *certificate
	created.ID = uuid.New()
	f.serverCertificates = append(f.serverCertificates, created)
	return nil
}

func (f *FakeStore) FindServerCertificateBySerials(_ context.Context, orgID uuid.UUID, serialNumbers []string) (*models.ServerCertificate, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, certificate := range f.serverCertificates {
		if certificate.OrgID == orgID && slices.Contains(serialNumbers, certificate.SerialNumber) {
			return &certificate, nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
}
