// Package agentvaulttest holds the in-memory Store and the contract every Store implementation must pass.
package agentvaulttest

import (
	"context"
	"slices"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	"github.com/infisical/api/internal/domain/agentvault/agentvault/store"
)

type fakeProject struct {
	orgID    uuid.UUID
	kind     string
	original bool
	deleted  bool
}

type fakeResource struct {
	projectID string
	inline    bool
	proxyType string
}

type fakeGrant struct {
	projectID string
	actorID   uuid.UUID
	groupID   *uuid.UUID
	grant     models.ResourceGrant
}

// Fake is an in-memory store.Store that is also its own Seeder.
type Fake struct {
	mu           sync.Mutex
	projects     map[string]fakeProject
	resources    map[store.Resource]map[string]fakeResource
	grants       []fakeGrant
	groupMembers map[uuid.UUID][]uuid.UUID
}

// NewFake returns an empty Fake.
func NewFake() *Fake {
	return &Fake{
		projects:     map[string]fakeProject{},
		resources:    map[store.Resource]map[string]fakeResource{},
		groupMembers: map[uuid.UUID][]uuid.UUID{},
	}
}

var _ store.Store = (*Fake)(nil)

func (f *Fake) live(orgID uuid.UUID, projectID string) bool {
	p, ok := f.projects[projectID]
	return ok && p.orgID == orgID && p.kind == "agent-vault" && !p.deleted
}

func (f *Fake) FindProjectID(_ context.Context, orgID uuid.UUID, projectID string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.live(orgID, projectID) {
		return projectID, nil
	}
	return "", nil
}

func (f *Fake) FindOriginalProjectID(_ context.Context, orgID uuid.UUID) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for id, p := range f.projects {
		if p.original && f.live(orgID, id) {
			return id, nil
		}
	}
	return "", nil
}

func (f *Fake) FilterProjectIDs(_ context.Context, orgID uuid.UUID, projectIDs []string) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	kept := []string{}
	for _, id := range projectIDs {
		if f.live(orgID, id) && !slices.Contains(kept, id) {
			kept = append(kept, id)
		}
	}
	return kept, nil
}

func (f *Fake) FindResourceProjectID(_ context.Context, lookup store.ResourceLookup) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.resources[lookup.Resource][lookup.ID]
	if !ok || r.inline || (lookup.ProxyType != "" && r.proxyType != lookup.ProxyType) || !f.live(lookup.OrgID, r.projectID) {
		return "", nil
	}
	return r.projectID, nil
}

func (f *Fake) ListResourceGrants(_ context.Context, projectID string, actorID uuid.UUID, resourceTypes []string) ([]models.ResourceGrant, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	found := []models.ResourceGrant{}
	for _, g := range f.grants {
		if g.projectID != projectID || !slices.Contains(resourceTypes, g.grant.ResourceType) {
			continue
		}
		if g.actorID == actorID || (g.groupID != nil && slices.Contains(f.groupMembers[*g.groupID], actorID)) {
			found = append(found, g.grant)
		}
	}
	return found, nil
}

func (f *Fake) Org(*testing.T) uuid.UUID { return uuid.New() }

func (f *Fake) Project(_ *testing.T, orgID uuid.UUID, kind string, original, deleted bool) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.projects[id] = fakeProject{orgID: orgID, kind: kind, original: original, deleted: deleted}
	return id
}

func (f *Fake) Resource(_ *testing.T, resource store.Resource, projectID string, inline bool, proxyType string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	if f.resources[resource] == nil {
		f.resources[resource] = map[string]fakeResource{}
	}
	f.resources[resource][id] = fakeResource{projectID: projectID, inline: inline, proxyType: proxyType}
	return id
}

func (f *Fake) User(*testing.T) uuid.UUID { return uuid.New() }

func (f *Fake) Group(_ *testing.T, _ uuid.UUID, members ...uuid.UUID) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.groupMembers[id] = members
	return id
}

func (f *Fake) Grant(_ *testing.T, in GrantSeed) {
	f.mu.Lock()
	defer f.mu.Unlock()
	grant := models.ResourceGrant{ResourceType: in.ResourceType, ResourceID: in.ResourceID, IsActive: in.IsActive}
	var actorID uuid.UUID
	if in.GroupID != nil {
		groupID := in.GroupID.String()
		grant.ViaGroupID = &groupID
	} else {
		actorID = in.UserID
	}
	f.grants = append(f.grants, fakeGrant{projectID: in.ProjectID, actorID: actorID, groupID: in.GroupID, grant: grant})
}
